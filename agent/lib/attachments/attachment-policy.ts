/**
 * Telegram attachment content policy.
 *
 * Exports:
 * - `ValidatedAttachmentContent`: canonical safe filename and content-derived media type.
 * - `validateAttachmentContent`: accepts arbitrary documents while validating native photos.
 * - External readable-text candidate and content guards for the restricted group workspace.
 */
import { extname, posix } from "node:path";

import { fileTypeFromBuffer } from "file-type";

import { AppError } from "../app-error.js";

// Linux allows 255 bytes per name, and a workspace write first creates a temporary name of 49 bytes
// (`workspace-storage.ts`); 200 bytes leave room for both. Characters were counted before, and 180
// Cyrillic ones are 360 bytes (Codex review, 6 November 2026).
const ATTACHMENT_FILENAME_MAX_BYTES = 200;
// A longer «extension» is part of the name, not a type: keeping it would leave no room for the stem.
const ATTACHMENT_EXTENSION_MAX_BYTES = 16;
const OCTET_STREAM_MEDIA_TYPE = "application/octet-stream";

const TEXT_EXTENSION_MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".csv": "text/csv",
  ".html": "text/html",
  ".json": "application/json",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".tsv": "text/tab-separated-values",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
};

const EXTERNAL_TEXT_EXTENSION_MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".csv": "text/csv",
  ".html": "text/html",
  ".json": "application/json",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".tsv": "text/tab-separated-values",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
};

export interface ValidatedAttachmentContent {
  fileName: string;
  mediaType: string;
}

export function isReadableTextDocumentCandidate(input: {
  fileName?: string;
  kind: "document" | "photo";
  mediaType?: string;
}): boolean {
  if (input.kind !== "document" || !input.fileName) return false;
  const extension = extname(input.fileName.normalize("NFKC")).toLowerCase();
  return EXTERNAL_TEXT_EXTENSION_MEDIA_TYPES[extension] !== undefined;
}

/** PDF, Word and PowerPoint the model reads in its own request (plan 2026-12-03, part 2). */
const OFFICE_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".doc",
  ".docx",
  ".pdf",
  ".ppt",
  ".pptx",
]);
const OFFICE_DOCUMENT_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "application/msword",
  "application/pdf",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

/** A Telegram document named or declared as one; its bytes decide later (`document-pages.ts`). */
export function isOfficeDocumentCandidate(input: {
  fileName?: string;
  kind: "document" | "photo";
  mediaType?: string;
}): boolean {
  if (input.kind !== "document") return false;
  const extension = input.fileName ? extname(input.fileName.normalize("NFKC")).toLowerCase() : "";
  return (
    OFFICE_DOCUMENT_EXTENSIONS.has(extension) ||
    OFFICE_DOCUMENT_MEDIA_TYPES.has(input.mediaType?.toLowerCase() ?? "")
  );
}

function textRequired(): AppError {
  return new AppError(
    "AGENT_ATTACHMENT_TEXT_REQUIRED",
    "В этой группе можно импортировать только UTF-8 файлы TXT, Markdown, JSON, CSV, TSV, HTML, XML или YAML",
  );
}

export async function validateReadableTextAttachmentContent(input: {
  bytes: Uint8Array;
  declaredMediaType?: string;
  fileName: string;
  kind: "document" | "photo";
}): Promise<ValidatedAttachmentContent> {
  const fileName = sanitizeAttachmentFileName(input.fileName);
  if (
    !isReadableTextDocumentCandidate({
      fileName,
      kind: input.kind,
      ...(input.declaredMediaType ? { mediaType: input.declaredMediaType } : {}),
    })
  )
    throw textRequired();
  const expectedMediaType = EXTERNAL_TEXT_EXTENSION_MEDIA_TYPES[extname(fileName).toLowerCase()]!;
  const detected = await fileTypeFromBuffer(input.bytes);
  // `file-type` recognizes XML despite its textual payload. Accept only an exact allowlisted match;
  // every binary format or text format hidden under a different extension remains rejected.
  if (detected && detected.mime !== expectedMediaType) throw textRequired();

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
    // Eve's read_file rejects NUL-bearing files as binary, so persistence must prove the same contract.
    if (text.includes("\0")) throw textRequired();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw textRequired();
  }
  return {
    fileName,
    mediaType: expectedMediaType,
  };
}

function sanitizeAttachmentFileName(fileName: string): string {
  // NFKC first: it turns fullwidth `／` and `＼` into separators, which the base name must see.
  const normalized = posix
    .basename(fileName.normalize("NFKC").replaceAll("\\", "/"))
    // oxlint-disable-next-line eslint/no-control-regex -- control characters are exactly what is stripped
    .replace(/[\u0000-\u001f\u007f]/gu, "_")
    .trim();
  if (!normalized || normalized === "." || normalized === "..") {
    throw new AppError(
      "AGENT_ATTACHMENT_FILENAME_INVALID",
      "Telegram передал некорректное имя файла",
    );
  }
  if (utf8Bytes(normalized) <= ATTACHMENT_FILENAME_MAX_BYTES) return normalized;

  // Preserve the extension because both validation and later document tooling depend on it.
  const found = extname(normalized);
  const extension = utf8Bytes(found) <= ATTACHMENT_EXTENSION_MAX_BYTES ? found : "";
  const stem = normalized.slice(0, normalized.length - extension.length);
  return `${clipUtf8(stem, ATTACHMENT_FILENAME_MAX_BYTES - utf8Bytes(extension)).trimEnd()}${extension}`;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** The longest prefix of whole characters within `maxBytes` of UTF-8. */
function clipUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    const size = utf8Bytes(character);
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += character.length;
  }
  return text.slice(0, end);
}

export async function validateAttachmentContent(input: {
  bytes: Uint8Array;
  declaredMediaType?: string;
  fileName: string;
  kind: "document" | "photo";
}): Promise<ValidatedAttachmentContent> {
  const fileName = sanitizeAttachmentFileName(input.fileName);
  const extension = extname(fileName).toLowerCase();
  const detected = await fileTypeFromBuffer(input.bytes);

  // Telegram's native photo transport must still contain an actual image. Documents deliberately
  // accept any detected binary format and retain the content-derived MIME despite misleading names.
  if (input.kind === "photo") {
    if (!detected?.mime.startsWith("image/")) {
      throw new AppError(
        "AGENT_ATTACHMENT_TYPE_MISMATCH",
        "Полученная фотография не является изображением",
      );
    }
    return { fileName, mediaType: detected.mime };
  }
  if (detected) return { fileName, mediaType: detected.mime };

  // Known text extensions become model-readable only after strict UTF-8 validation. Every other
  // opaque payload is still persisted, but receives a conservative binary MIME.
  const textMediaType = TEXT_EXTENSION_MEDIA_TYPES[extension];
  if (textMediaType) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
      return { fileName, mediaType: textMediaType };
    } catch {
      // A text-looking filename never upgrades undecodable bytes to trusted text.
    }
  }
  return { fileName, mediaType: OCTET_STREAM_MEDIA_TYPE };
}
