/**
 * DeepSeek Search API client (`POST /v1/tools/search`; plan 2026-12-03, part 3).
 *
 * Exports:
 * - `WEB_SEARCH_INPUT`: the model's input: a query of at most 128 characters (the API's own limit)
 *   and how many results to return.
 * - `createDeepSeekSearchClient`: one request, bounded results for the model.
 *
 * Key constructs:
 * - The search used to be a model call with a server search tool; the Search API returns ranked
 *   results itself, each with a summary written for a model (api-docs.deepseek.com/guides/search,
 *   4 December 2026). It costs $0.75 per 1 000 searches that find something.
 * - An empty result is an answer; a failure is named by its status and never retried here: the
 *   person is told, as everywhere in the application, instead of a substitute source.
 */
import { z } from "zod";

import { AppError } from "../app-error.js";
import {
  DEEPSEEK_API_ORIGIN,
  deepSeekToolFailure,
  postToolApi,
  readAnswerJson,
  unexpectedAnswer,
  webAddress,
} from "../deepseek/deepseek-tool-api.js";
import { sliceText } from "../display-text.js";
import { isRecord as record } from "../json-value.js";

const SEARCH_URL = `${DEEPSEEK_API_ORIGIN}/v1/tools/search`;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
// DeepSeek documents 600-800 characters, probe P1 had 1 647 to 2 635; longer ones are cut and marked.
const MAX_SUMMARY_CHARACTERS = 3_000;
const MAX_TITLE_CHARACTERS = 300;
const DEFAULT_TIMEOUT_MS = 30_000;

export const WEB_SEARCH_INPUT = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .describe(
        'Поисковый запрос до 128 знаков; можно с операторами: site:ria.ru, after:2026-11-01, before:2026, lang:ru, "точная фраза", -слово',
      ),
    maxResults: z.number().int().min(1).max(10).default(5),
  })
  .strict();

export interface SearchResult {
  date: string | null;
  site: string | null;
  summary: string;
  title: string;
  /** The summary was longer and is cut. */
  truncated?: true;
  url: string;
}

interface SearchInput {
  abortSignal?: AbortSignal;
  maxResults?: number;
  query: string;
}

function failed(): AppError {
  return new AppError(
    "AGENT_WEB_SEARCH_FAILED",
    "Поисковый сервис не подтвердил результат. Не выдавайте ответ по памяти за результат поиска",
  );
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function parseResults(payload: unknown, maxResults: number): SearchResult[] {
  if (!record(payload) || !Array.isArray(payload.results)) {
    throw unexpectedAnswer("AGENT_WEB_SEARCH", failed());
  }
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  for (const item of payload.results) {
    if (!record(item)) continue;
    const url = webAddress(item.url);
    if (url === null || seen.has(url)) continue;
    seen.add(url);
    const fullSummary = text(item.summary) ?? text(item.snippet) ?? "";
    const summary = sliceText(fullSummary, MAX_SUMMARY_CHARACTERS);
    results.push({
      date: text(item.date),
      site: text(item.site_name),
      summary,
      title: sliceText(text(item.title) ?? url, MAX_TITLE_CHARACTERS),
      ...(summary.length < fullSummary.length ? { truncated: true as const } : {}),
      url,
    });
    if (results.length === maxResults) break;
  }
  return results;
}

export function createDeepSeekSearchClient(options: {
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}) {
  return async (input: SearchInput): Promise<{ results: SearchResult[] }> => {
    const parsed = WEB_SEARCH_INPUT.safeParse({
      query: input.query,
      ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
    });
    if (!parsed.success) {
      throw new AppError(
        "AGENT_WEB_SEARCH_INPUT_INVALID",
        "Укажите непустой запрос до 128 знаков (уточняйте операторами site:, after:, lang:) и от 1 до 10 результатов",
      );
    }
    if (!options.apiKey || /\s/u.test(options.apiKey)) {
      throw new AppError(
        "AGENT_WEB_SEARCH_NOT_CONFIGURED",
        "Не настроен ключ DeepSeek для веб-поиска",
      );
    }
    const started = Date.now();
    const response = await postToolApi({
      abortSignal: input.abortSignal,
      body: { count: parsed.data.maxResults, query: parsed.data.query },
      fetch: options.fetch,
      headers: { authorization: `Bearer ${options.apiKey}` },
      prefix: "AGENT_WEB_SEARCH",
      statusFailure: (status) =>
        status === 400
          ? new AppError(
              "AGENT_WEB_SEARCH_INPUT_INVALID",
              "DeepSeek отклонил запрос; переформулируй его короче или без лишних операторов",
            )
          : deepSeekToolFailure("AGENT_WEB_SEARCH", status),
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      url: SEARCH_URL,
    });
    const payload = await readAnswerJson(response, {
      failure: failed(),
      maxBytes: MAX_RESPONSE_BYTES,
      prefix: "AGENT_WEB_SEARCH",
      tooLarge: failed,
    });
    const results = parseResults(payload, parsed.data.maxResults);
    console.info(
      JSON.stringify({
        code: "AGENT_WEB_SEARCH_RESULT",
        ms: Date.now() - started,
        results: results.length,
      }),
    );
    return { results };
  };
}
