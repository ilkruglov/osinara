/**
 * What the web clients share when they call DeepSeek outside the model's own request: the Search
 * and Fetch APIs and the search by image (plan 2026-12-03, part 3).
 *
 * Exports:
 * - `DEEPSEEK_API_ORIGIN`: the host the clients call.
 * - `deepSeekToolFailure`: the stable error of a documented status.
 * - `postToolApi`: one POST under the deadline and the turn's cancellation; a failure before the
 *   answer is "try later", a refused status is named and its body dropped; never retried.
 * - `readAnswerJson`: the JSON body of an answer; a body broken while reading is "try later" too.
 * - `unexpectedAnswer`: logs an answer of a shape the client does not know.
 * - `webAddress`: a found page's address, if it is one the model may cite.
 *
 * Key construct:
 * - Logs carry codes and statuses only: a query, an address or a question may carry private words.
 */
import { AppError, isAppError } from "../app-error.js";
import { readBoundedBody } from "../bounded-body.js";
import { deadlineSignal } from "../request-signal.js";

export const DEEPSEEK_API_ORIGIN = "https://api.deepseek.com";

const MAX_URL_CHARACTERS = 2_048;

export type ToolApiPrefix = "AGENT_IMAGE_SEARCH" | "AGENT_WEB_FETCH" | "AGENT_WEB_SEARCH";

export function deepSeekToolFailure(prefix: ToolApiPrefix, status: number): AppError {
  if (status === 401) {
    return new AppError(`${prefix}_NOT_CONFIGURED`, "DeepSeek не принял ключ доступа");
  }
  if (status === 402) {
    return new AppError(
      `${prefix}_BALANCE_EXHAUSTED`,
      "На счёте DeepSeek закончились средства; скажи об этом человеку",
    );
  }
  if (status === 408 || status === 429 || status >= 500) {
    return new AppError(
      `${prefix}_UNAVAILABLE`,
      "Сервис DeepSeek временно не ответил; скажи человеку, что попробуешь позже, и не подставляй ответ по памяти",
    );
  }
  return new AppError(`${prefix}_FAILED`, "Сервис DeepSeek не выполнил запрос");
}

export async function postToolApi(request: {
  abortSignal?: AbortSignal;
  body: unknown;
  fetch?: typeof globalThis.fetch;
  headers: Readonly<Record<string, string>>;
  prefix: ToolApiPrefix;
  /** The error of a refused status; by default `deepSeekToolFailure`. */
  statusFailure?: (status: number) => AppError;
  timeoutMs: number;
  url: string;
}): Promise<Response> {
  let response: Response;
  try {
    response = await (request.fetch ?? globalThis.fetch)(request.url, {
      body: JSON.stringify(request.body),
      headers: { "content-type": "application/json", ...request.headers },
      method: "POST",
      redirect: "error",
      signal: deadlineSignal(request.timeoutMs, request.abortSignal),
    });
  } catch (error) {
    // A cancelled turn, the deadline or the network: the same "try later" for the person.
    console.warn(
      JSON.stringify({
        code: `${request.prefix}_REQUEST_FAILED`,
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    throw deepSeekToolFailure(request.prefix, 504);
  }
  if (!response.ok) {
    await response.body?.cancel();
    console.warn(
      JSON.stringify({ code: `${request.prefix}_HTTP_FAILED`, status: response.status }),
    );
    throw (request.statusFailure ?? ((status) => deepSeekToolFailure(request.prefix, status)))(
      response.status,
    );
  }
  return response;
}

export function unexpectedAnswer(prefix: ToolApiPrefix, failure: AppError): AppError {
  console.warn(JSON.stringify({ code: `${prefix}_RESPONSE_INVALID` }));
  return failure;
}

/**
 * The JSON body of an answer. A body broken while reading (the deadline, a cancelled turn, the
 * network) is "try later", like a failure before the answer; one past the limit is `tooLarge`; one
 * that is not JSON is the caller's failure, with a log line.
 */
export async function readAnswerJson(
  response: Response,
  options: { failure: AppError; maxBytes: number; prefix: ToolApiPrefix; tooLarge: () => AppError },
): Promise<unknown> {
  let body: Buffer;
  try {
    body = await readBoundedBody(response, options.maxBytes, options.tooLarge);
  } catch (error) {
    if (isAppError(error)) throw error;
    console.warn(
      JSON.stringify({
        code: `${options.prefix}_REQUEST_FAILED`,
        error: error instanceof Error ? error.name : "unknown",
      }),
    );
    throw deepSeekToolFailure(options.prefix, 504);
  }
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw unexpectedAnswer(options.prefix, options.failure);
  }
}

/** A result's address if it is http(s) without credentials and of sane length, else null. */
export function webAddress(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_URL_CHARACTERS) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}
