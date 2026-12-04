/**
 * DeepSeek Files API client (api-docs.deepseek.com/guides/files_api and document_parsing).
 *
 * Exports:
 * - `DOCUMENT_FILE_LIFETIME_SECONDS`: the longest lifetime the API takes, 30 days from creation;
 *   a session that carries a document rotates before it ends (`session-policy.ts`).
 * - `createDeepSeekFilesClient`: uploads a document for layout parsing and deletes files.
 * - `DeepSeekFilesClient`: its contract.
 *
 * Key constructs:
 * - The upload parses the document before it answers (up to 120 s to send and 120 s to parse);
 *   the returned id is ready for `input_file`.
 * - Documented statuses become stable codes; the provider's message is not passed on (it can quote
 *   the file). A delete of a file DeepSeek no longer has counts as done.
 */
import { AppError } from "../app-error.js";
import { asRecord } from "../json-value.js";
import { readBoundedBody } from "../bounded-body.js";
import { deadlineSignal } from "../request-signal.js";

export const DOCUMENT_FILE_LIFETIME_SECONDS = 30 * 24 * 60 * 60;

/** Sending and parsing take up to 120 s each at DeepSeek. */
const UPLOAD_TIMEOUT_MS = 300_000;
const DELETE_TIMEOUT_MS = 30_000;
const MAX_ANSWER_BYTES = 64 * 1024;

export interface DeepSeekFilesClient {
  upload(
    document: { bytes: Uint8Array; filename: string; mediaType: string },
    signal?: AbortSignal,
  ): Promise<{ expiresAt: Date; fileId: string }>;
  delete(fileId: string, signal?: AbortSignal): Promise<void>;
}

function uploadError(status: number): AppError {
  if (status === 400) {
    return new AppError(
      "AGENT_DOCUMENT_UNREADABLE",
      "Документ не читается: он повреждён, защищён паролем или в неподдерживаемом формате",
    );
  }
  if (status === 413) {
    return new AppError("AGENT_DOCUMENT_TOO_LARGE", "Документ больше, чем принимает разбор");
  }
  if (status === 429 || status === 503) {
    return new AppError(
      "AGENT_DOCUMENT_UPLOAD_BUSY",
      "Разбор документов сейчас занят, попробуйте позже",
    );
  }
  return new AppError(
    "AGENT_DOCUMENT_UPLOAD_FAILED",
    `Не удалось разобрать документ (HTTP ${status})`,
  );
}

function unreadableAnswer(): AppError {
  return new AppError("AGENT_DOCUMENT_UPLOAD_FAILED", "Разбор документа вернул непонятный ответ");
}

export function createDeepSeekFilesClient(options: {
  apiKey: string;
  baseUrl: string;
  fetch?: typeof fetch;
}): DeepSeekFilesClient {
  const send = options.fetch ?? globalThis.fetch;
  const base = options.baseUrl.replace(/\/+$/u, "");
  const authorization = { authorization: `Bearer ${options.apiKey}` };
  return {
    async upload(document, signal) {
      const form = new FormData();
      // `purpose` goes before `file`: sent after it, DeepSeek answers 400.
      form.append("purpose", "rich_layout_recognition");
      form.append("expires_after[anchor]", "created_at");
      form.append("expires_after[seconds]", String(DOCUMENT_FILE_LIFETIME_SECONDS));
      form.append(
        "file",
        new Blob([Buffer.from(document.bytes)], { type: document.mediaType }),
        document.filename,
      );
      const response = await send(`${base}/files`, {
        body: form,
        headers: authorization,
        method: "POST",
        signal: deadlineSignal(UPLOAD_TIMEOUT_MS, signal),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw uploadError(response.status);
      }
      const body = await readBoundedBody(response, MAX_ANSWER_BYTES, unreadableAnswer);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        throw unreadableAnswer();
      }
      const answer = asRecord(parsed);
      if (
        answer === null ||
        typeof answer.id !== "string" ||
        answer.id.length === 0 ||
        typeof answer.expires_at !== "number"
      ) {
        throw unreadableAnswer();
      }
      return { expiresAt: new Date(answer.expires_at * 1_000), fileId: answer.id };
    },

    async delete(fileId, signal) {
      const response = await send(`${base}/files/${encodeURIComponent(fileId)}`, {
        headers: authorization,
        method: "DELETE",
        signal: deadlineSignal(DELETE_TIMEOUT_MS, signal),
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.ok || response.status === 404) return;
      throw new AppError(
        "AGENT_DOCUMENT_DELETE_FAILED",
        `Не удалось удалить файл у DeepSeek (HTTP ${response.status})`,
      );
    },
  };
}
