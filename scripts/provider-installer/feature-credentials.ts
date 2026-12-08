/**
 * Credentials of the optional host features.
 *
 * Exports:
 * - `validateFalKey`: proves fal.ai accepts the key with one free request.
 * - `requireBrowserlessKey`: the Browserless token's shape; the service offers no free check.
 * - `requireGoogleClient`: the OAuth web client's id and secret; Google checks them on the first
 *   connection only.
 *
 * Key constructs:
 * - fal: `GET api.fal.ai/v1/models/pricing?endpoint_id=…` needs a key of any scope and no
 *   payment; a wrong key is 401 (fal docs, platform-apis/v1/models/pricing, 6 December 2026). The
 *   endpoint is the chosen model's text-to-image one, the address the agent uses later.
 * - A failed check is never replaced by a guess: fal refusing the key and fal not answering are
 *   two named errors, and nothing is written in either case.
 */
import {
  FAL_IMAGE_MODELS,
  type FalImageModelId,
} from "../../agent/lib/image-generation/fal-image-models.js";
import { InstallerError } from "./errors.js";

const FAL_PRICING_URL = "https://api.fal.ai/v1/models/pricing";
/**
 * Printable ASCII without spaces, quotes or backslashes: a header value and a single-quoted `.env`
 * value (Compose reads a backslash before the closing quote as an escape and fails on the file).
 */
const TOKEN_PATTERN = /^[!#-&(-[\]-~]+$/u;
const GOOGLE_CLIENT_ID_PATTERN = /^[!#-&(-[\]-~]+\.apps\.googleusercontent\.com$/u;

export async function validateFalKey(input: {
  readonly fetch: typeof globalThis.fetch;
  readonly key: string;
  readonly model: FalImageModelId;
  readonly timeoutMs: number;
}): Promise<void> {
  const key = input.key.trim();
  if (!TOKEN_PATTERN.test(key)) {
    throw new InstallerError(
      "OSINARA_FEATURE_FAL_KEY_INVALID",
      "Ключ fal.ai пуст или содержит пробелы, кавычки, обратную косую черту либо не латинские символы",
    );
  }
  const url = new URL(FAL_PRICING_URL);
  url.searchParams.set("endpoint_id", FAL_IMAGE_MODELS[input.model].textToImage);
  let status: number;
  try {
    const response = await input.fetch(url.toString(), {
      headers: { authorization: `Key ${key}` },
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(input.timeoutMs),
    });
    status = response.status;
    await response.body?.cancel();
  } catch (error) {
    throw new InstallerError(
      "OSINARA_FEATURE_FAL_CHECK_FAILED",
      "Не удалось проверить ключ fal.ai: сервис не ответил. Проверьте сеть и повторите",
      { cause: error },
    );
  }
  if (status === 401 || status === 403) {
    throw new InstallerError("OSINARA_FEATURE_FAL_KEY_REJECTED", "fal.ai не принял этот ключ");
  }
  if (status < 200 || status >= 300) {
    throw new InstallerError(
      "OSINARA_FEATURE_FAL_CHECK_FAILED",
      `Не удалось проверить ключ fal.ai: сервис ответил ${String(status)}. Повторите позже`,
    );
  }
}

export function requireBrowserlessKey(value: string): string {
  const key = value.trim();
  if (!TOKEN_PATTERN.test(key)) {
    throw new InstallerError(
      "OSINARA_FEATURE_BROWSERLESS_KEY_INVALID",
      "Ключ Browserless пуст или содержит пробелы, кавычки, обратную косую черту либо не латинские символы",
    );
  }
  return key;
}

export function requireGoogleClient(
  clientId: string,
  clientSecret: string,
): { readonly clientId: string; readonly clientSecret: string } {
  const id = clientId.trim();
  const secret = clientSecret.trim();
  if (!GOOGLE_CLIENT_ID_PATTERN.test(id) || !TOKEN_PATTERN.test(secret)) {
    throw new InstallerError(
      "OSINARA_FEATURE_GOOGLE_CLIENT_INVALID",
      "Нужны client ID вида …apps.googleusercontent.com и client secret OAuth-клиента Google без пробелов и кавычек",
    );
  }
  return { clientId: id, clientSecret: secret };
}
