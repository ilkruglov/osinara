/**
 * DeepSeek Fetch API client (`POST /v1/tools/fetch`; plan 2026-12-03, part 3).
 *
 * Exports:
 * - `WEB_FETCH_PART_CHARACTERS`: the most characters of a page one call returns.
 * - `WEB_FETCH_INPUT`: the model's input: an address and where to start reading.
 * - `createPageCache`: pages read lately, by their address, within a size bound.
 * - `createDeepSeekFetchClient`: one request; the page as Markdown, in parts.
 *
 * Key constructs:
 * - DeepSeek reads the page on its own servers and returns Markdown (api-docs.deepseek.com/guides/
 *   search, 4 December 2026): no request leaves our network, so the old proxy, redirect and address
 *   checks have nothing left to guard; the address is still checked as the API requires it. A call
 *   costs $0.75 per 1 000 pages read.
 * - A long page comes in parts with its full length and the next offset: an unmarked cut would read
 *   as "the page says nothing more" (a Wikipedia article came to 65 KB in probe P2). A page read is
 *   kept 10 minutes by its address (owner, 4 December 2026), so the next parts cost no new read
 *   and cannot shift if the page changes meanwhile. The address alone is the key: DeepSeek reads
 *   the page the same for any chat that knows the address.
 * - Failures are named by their status and never retried or replaced by another source.
 */
import { z } from "zod";

import { AppError } from "../app-error.js";
import { sliceText } from "../display-text.js";
import { isRecord as record } from "../json-value.js";
import {
  DEEPSEEK_API_ORIGIN,
  deepSeekToolFailure,
  postToolApi,
  readAnswerJson,
  unexpectedAnswer,
} from "../deepseek/deepseek-tool-api.js";

const FETCH_URL = `${DEEPSEEK_API_ORIGIN}/v1/tools/fetch`;
export const WEB_FETCH_PART_CHARACTERS = 40_000;
const MAX_URL_CHARACTERS = 8_192;
const MAX_TITLE_CHARACTERS = 300;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

export const WEB_FETCH_INPUT = z
  .object({
    url: z
      .string()
      .max(MAX_URL_CHARACTERS)
      .describe("Полный http(s)-адрес страницы, например https://ru.wikipedia.org/wiki/Джоконда"),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe("С какого знака читать: nextOffset прошлого ответа; по умолчанию с начала"),
  })
  .strict();

export interface FetchedPage {
  content: string;
  nextOffset: number | null;
  offset: number;
  title: string;
  totalCharacters: number;
  url: string;
}

interface FetchInput {
  abortSignal?: AbortSignal;
  offset?: number;
  url: string;
}

function inputInvalid(): AppError {
  return new AppError(
    "AGENT_WEB_FETCH_INPUT_INVALID",
    "Передайте полный http(s)-адрес страницы с сайтом, без логина и пароля, до 8 192 знаков",
  );
}

function pageUnavailable(): AppError {
  return new AppError(
    "AGENT_WEB_FETCH_PAGE_UNAVAILABLE",
    "Страницу получить не удалось: адрес недоступен, сайт запретил чтение, тип файла не поддерживается (например PDF) или на странице нет текста. Не пересказывай страницу по памяти",
  );
}

interface CachedPage {
  content: string;
  readAt: number;
  title: string;
}

export interface PageCache {
  get(url: string): { content: string; title: string } | undefined;
  set(url: string, page: { content: string; title: string }): void;
}

/** Pages read lately by their address, kept `ttlMs` and within `maxCharacters` in all. */
export function createPageCache(options: {
  maxCharacters: number;
  now?: () => number;
  ttlMs: number;
}): PageCache {
  const now = options.now ?? Date.now;
  // A Map keeps insertion order: the first entry is the oldest read.
  const pages = new Map<string, CachedPage>();
  let characters = 0;
  const drop = (url: string) => {
    const page = pages.get(url);
    if (page === undefined) return;
    characters -= page.content.length;
    pages.delete(url);
  };
  return {
    get(url) {
      const page = pages.get(url);
      if (page === undefined) return undefined;
      if (now() - page.readAt > options.ttlMs) {
        drop(url);
        return undefined;
      }
      return { content: page.content, title: page.title };
    },
    set(url, page) {
      drop(url);
      if (page.content.length > options.maxCharacters) return;
      while (characters + page.content.length > options.maxCharacters) {
        const oldest = pages.keys().next().value;
        if (oldest === undefined) break;
        drop(oldest);
      }
      pages.set(url, { ...page, readAt: now() });
      characters += page.content.length;
    },
  };
}

function failed(): AppError {
  return new AppError("AGENT_WEB_FETCH_FAILED", "Сервис DeepSeek не вернул текст страницы");
}

/** The address as DeepSeek accepts it: http or https with a host and no credentials. */
function pageAddress(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw inputInvalid();
  }
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname) throw inputInvalid();
  if (url.username || url.password) throw inputInvalid();
  return value;
}

function statusFailure(status: number): AppError {
  if (status === 400) return inputInvalid();
  if (status === 403) {
    return new AppError(
      "AGENT_WEB_FETCH_REFUSED",
      "DeepSeek отказался читать эту страницу по своей политике безопасности; скажи об этом человеку",
    );
  }
  if (status === 404) return pageUnavailable();
  return deepSeekToolFailure("AGENT_WEB_FETCH", status);
}

/** A part from `offset`, never starting or ending inside a surrogate pair. */
function part(content: string, offset: number): { content: string; offset: number } {
  let start = Math.min(offset, content.length);
  const code = content.charCodeAt(start);
  if (start > 0 && code >= 0xdc00 && code <= 0xdfff) start -= 1;
  return { content: sliceText(content.slice(start), WEB_FETCH_PART_CHARACTERS), offset: start };
}

interface FetchClientOptions {
  apiKey: string;
  /** Pages read lately; without it every call reads the page anew. */
  cache?: PageCache;
  fetch?: typeof globalThis.fetch;
  maxResponseBytes?: number;
  timeoutMs?: number;
}

function tooLarge(): AppError {
  return new AppError(
    "AGENT_WEB_FETCH_TOO_LARGE",
    "Страница слишком большая, чтобы её прочитать; попроси человека прислать нужный раздел",
  );
}

/** One read of the page at DeepSeek: its title and its whole Markdown, or the named failure. */
async function readPage(
  url: string,
  options: FetchClientOptions,
  abortSignal: AbortSignal | undefined,
): Promise<{ content: string; title: string }> {
  const started = Date.now();
  // Logs carry the status only: the address may carry a private token in its query.
  const response = await postToolApi({
    abortSignal,
    body: { url },
    fetch: options.fetch,
    headers: { authorization: `Bearer ${options.apiKey}` },
    prefix: "AGENT_WEB_FETCH",
    statusFailure,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    url: FETCH_URL,
  });
  const payload = await readAnswerJson(response, {
    failure: failed(),
    maxBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    prefix: "AGENT_WEB_FETCH",
    tooLarge,
  });
  if (!record(payload) || typeof payload.content !== "string") {
    throw unexpectedAnswer("AGENT_WEB_FETCH", failed());
  }
  // The documented answer without text is 404; an empty 200 is the same page without text.
  if (!payload.content.trim()) throw pageUnavailable();
  console.info(
    JSON.stringify({
      code: "AGENT_WEB_FETCH_RESULT",
      characters: payload.content.length,
      ms: Date.now() - started,
    }),
  );
  return {
    content: payload.content,
    title: sliceText(typeof payload.title === "string" ? payload.title : "", MAX_TITLE_CHARACTERS),
  };
}

export function createDeepSeekFetchClient(options: FetchClientOptions) {
  return async (input: FetchInput): Promise<FetchedPage> => {
    const parsed = WEB_FETCH_INPUT.safeParse({
      url: input.url,
      ...(input.offset === undefined ? {} : { offset: input.offset }),
    });
    if (!parsed.success) throw inputInvalid();
    const url = pageAddress(parsed.data.url);
    if (!options.apiKey || /\s/u.test(options.apiKey)) {
      throw new AppError(
        "AGENT_WEB_FETCH_NOT_CONFIGURED",
        "Не настроен ключ DeepSeek для чтения страниц",
      );
    }
    let page = options.cache?.get(url);
    if (page === undefined) {
      page = await readPage(url, options, input.abortSignal);
      options.cache?.set(url, page);
    }
    const chunk = part(page.content, parsed.data.offset);
    const end = chunk.offset + chunk.content.length;
    return {
      content: chunk.content,
      nextOffset: end < page.content.length ? end : null,
      offset: chunk.offset,
      title: page.title,
      totalCharacters: page.content.length,
      url,
    };
  };
}
