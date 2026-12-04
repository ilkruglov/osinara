/**
 * Documents the model reads in its own request (plan 2026-12-03, part 2).
 *
 * Exports:
 * - `turnDocumentSources`: the PDF, Word or PowerPoint file of the current message and of the
 *   message it answers, as Telegram attachments.
 * - `loadTurnDocuments`: downloads them, counts their pages in a process of its own
 *   (`document-info-process.ts`) and uploads to DeepSeek what goes into the request, recording each
 *   file for its session; a document that does not go in is named with its reason, never silently
 *   dropped. Once an external group's right is gone before an upload, none goes in.
 * - `turnDocumentParts`: each document after a line saying whose it is, referenced by its file id
 *   (`input_file` on the Responses API; DeepSeek takes documents only by id).
 * - `documentsContext`: one context line for the documents that did not come.
 * - `TURN_DOCUMENT_LABELS`, `TURN_DOCUMENT_REFUSALS`: the lines the model reads; tests compare with
 *   them, not with their wording (project rule).
 *
 * Key construct:
 * - A document is recorded for its session before it goes into the request: the session rotates
 *   before a recorded file expires or a request would carry more than 20 (`session-policy.ts`). A
 *   file that could not be recorded is deleted at DeepSeek and does not go in.
 */
import type { FilePart } from "ai";
import type { TelegramAttachment, TelegramMessage } from "eve/channels/telegram";

import { isAppError } from "../app-error.js";
import { sliceText } from "../display-text.js";
import { classifyTelegramInboundMedia } from "../telegram-message-policy.js";
import type { DocumentInfoOutcome } from "./document-info-process.js";
import { DOCUMENT_MAX_PAGES } from "./document-pages.js";

/** The current message, or the message it answers. */
export type TurnDocumentRole = "current" | "reply";

export interface TurnDocumentSource {
  attachment: TelegramAttachment;
  role: TurnDocumentRole;
}

export interface TurnDocument {
  fileId: string;
  filename: string;
  mediaType: string;
  role: TurnDocumentRole;
}

export type TurnDocumentRefusal =
  | { pages: number; reason: "pages"; role: TurnDocumentRole }
  | {
      reason: "busy" | "in_answer" | "legacy" | "unavailable" | "unreadable" | "unsupported";
      role: TurnDocumentRole;
    };

export interface TurnDocuments {
  documents: TurnDocument[];
  refused: TurnDocumentRefusal[];
}

export const TURN_DOCUMENT_LABELS: Readonly<Record<TurnDocumentRole, string>> = {
  current: "Документ из текущего сообщения:",
  reply: "Документ из сообщения, на которое ответили:",
};

/** Whose a refused document is; every refusal line goes on after it, hence the closing comma. */
export const TURN_DOCUMENT_WHOSE: Readonly<Record<TurnDocumentRole, string>> = {
  current: "текущего сообщения",
  reply: "сообщения, на которое ответили,",
};

export const TURN_DOCUMENT_REFUSALS = {
  // Eve answers Mia's pending question with the caption alone: the document stays out.
  in_answer: (whose: string) =>
    `Документ из ${whose} в запрос не попал: это ответ на твой вопрос, а он доходит только текстом. Не описывай документ.`,
  unsupported: (whose: string) =>
    `Документ из ${whose} в запрос не попал: подключённая модель документы не читает. Скажи об этом человеку.`,
  busy: (whose: string) =>
    `Разбор документа из ${whose} сейчас занят: скажи человеку, что прочитать его не получилось, и попроси прислать позже.`,
  legacy: (whose: string) =>
    `Документ из ${whose} в старом формате DOC или PPT, прочитать его нельзя: попроси прислать PDF или DOCX.`,
  pages: (whose: string, pages: number) =>
    `Документ из ${whose} длиннее ${DOCUMENT_MAX_PAGES} страниц (${pages}), в запрос он не попал: скажи человеку и попроси нужные страницы или раздел.`,
  unavailable: (whose: string) =>
    `Документ из ${whose} получить не удалось: не описывай его и скажи об этом человеку.`,
  unreadable: (whose: string) =>
    `Документ из ${whose} не читается (повреждён, защищён паролем или устроен слишком сложно): скажи об этом человеку.`,
} as const;

function documentAttachment(message: TelegramMessage): TelegramAttachment | null {
  return classifyTelegramInboundMedia(message) === "office_document_candidate"
    ? (message.attachments[0] ?? null)
    : null;
}

export function turnDocumentSources(
  message: TelegramMessage,
  replyTarget: TelegramMessage | null,
): TurnDocumentSource[] {
  const sources: TurnDocumentSource[] = [];
  const current = documentAttachment(message);
  if (current !== null) sources.push({ attachment: current, role: "current" });
  const reply =
    replyTarget === null || replyTarget.messageId === message.messageId
      ? null
      : documentAttachment(replyTarget);
  if (reply !== null) sources.push({ attachment: reply, role: "reply" });
  return sources;
}

export interface TurnDocumentDependencies {
  /** The external group's right as it stands now; absent in trusted chats. */
  allowed?(): Promise<boolean>;
  download(attachment: TelegramAttachment): Promise<Uint8Array>;
  /** The document's kind and page count, from a process of its own. */
  inspect(bytes: Uint8Array): Promise<DocumentInfoOutcome>;
  upload(document: {
    bytes: Uint8Array;
    filename: string;
    mediaType: string;
  }): Promise<{ expiresAt: Date; fileId: string }>;
  /** Records the uploaded file for the turn's session. */
  record(file: { expiresAt: Date; fileId: string }): Promise<void>;
  /** Deletes a file at DeepSeek that could not be recorded; a failure is left to its expiry. */
  discard?(fileId: string): Promise<void>;
}

function errorCode(error: unknown): string {
  return isAppError(error) ? error.code : error instanceof Error ? error.name : "unknown";
}

function logUnavailable(role: TurnDocumentRole, error: unknown): void {
  // A code only: a provider or Telegram message can quote the file.
  console.warn(
    JSON.stringify({ code: "AGENT_TURN_DOCUMENT_UNAVAILABLE", error: errorCode(error), role }),
  );
}

/** The external group's right went away while the turn's documents were prepared. */
const REVOKED = Symbol("revoked");

async function loadOne(
  source: TurnDocumentSource,
  dependencies: TurnDocumentDependencies,
): Promise<TurnDocument | TurnDocumentRefusal | typeof REVOKED> {
  const { role } = source;
  let bytes: Uint8Array;
  try {
    bytes = await dependencies.download(source.attachment);
  } catch (error) {
    logUnavailable(role, error);
    return { reason: "unavailable", role };
  }
  const inspected = await dependencies.inspect(bytes);
  if ("failed" in inspected) {
    console.warn(
      JSON.stringify({ code: "AGENT_DOCUMENT_INFO_FAILED", reason: inspected.failed, role }),
    );
    return { reason: "unreadable", role };
  }
  const { info } = inspected;
  if (info === null) return { reason: "unreadable", role };
  if (info.kind === "legacy") return { reason: "legacy", role };
  if (info.pages === null) return { reason: "unreadable", role };
  if (info.pages > DOCUMENT_MAX_PAGES) return { pages: info.pages, reason: "pages", role };
  const filename = sliceText(source.attachment.fileName ?? `document.${info.kind}`, 200);
  if (dependencies.allowed !== undefined && !(await dependencies.allowed())) return REVOKED;
  let uploaded: { expiresAt: Date; fileId: string };
  try {
    uploaded = await dependencies.upload({ bytes, filename, mediaType: info.mediaType });
  } catch (error) {
    const code = errorCode(error);
    if (code === "AGENT_DOCUMENT_UNREADABLE") return { reason: "unreadable", role };
    if (code === "AGENT_DOCUMENT_UPLOAD_BUSY") return { reason: "busy", role };
    logUnavailable(role, error);
    return { reason: "unavailable", role };
  }
  try {
    await dependencies.record(uploaded);
  } catch (error) {
    logUnavailable(role, error);
    await dependencies.discard?.(uploaded.fileId).catch(() => undefined);
    return { reason: "unavailable", role };
  }
  return { fileId: uploaded.fileId, filename, mediaType: info.mediaType, role };
}

export async function loadTurnDocuments(
  sources: readonly TurnDocumentSource[],
  dependencies: TurnDocumentDependencies,
): Promise<TurnDocuments> {
  const documents: TurnDocument[] = [];
  const refused: TurnDocumentRefusal[] = [];
  for (const source of sources) {
    const outcome = await loadOne(source, dependencies);
    // Already uploaded documents stay recorded for the session, whose revocation rotates it.
    if (outcome === REVOKED) return { documents: [], refused: [] };
    if ("fileId" in outcome) documents.push(outcome);
    else refused.push(outcome);
  }
  return { documents, refused };
}

/** Each document after a line saying whose it is; the AI SDK sends the reference as `input_file`. */
export function turnDocumentParts(
  documents: readonly TurnDocument[],
): ({ text: string; type: "text" } | FilePart)[] {
  return documents.flatMap((document) => [
    { text: TURN_DOCUMENT_LABELS[document.role], type: "text" as const },
    {
      data: { reference: { openai: document.fileId }, type: "reference" as const },
      filename: document.filename,
      mediaType: document.mediaType,
      type: "file" as const,
    },
  ]);
}

/** One context line for the documents that did not come; null when all did. */
export function documentsContext(turnDocuments: TurnDocuments): string | null {
  if (turnDocuments.refused.length === 0) return null;
  return turnDocuments.refused
    .map((refusal) =>
      refusal.reason === "pages"
        ? TURN_DOCUMENT_REFUSALS.pages(TURN_DOCUMENT_WHOSE[refusal.role], refusal.pages)
        : TURN_DOCUMENT_REFUSALS[refusal.reason](TURN_DOCUMENT_WHOSE[refusal.role]),
    )
    .join("\n");
}
