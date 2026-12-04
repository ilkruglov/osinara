/**
 * Documents the model reads in its own request: their type and page count.
 *
 * Exports:
 * - `DOCUMENT_MAX_PAGES`: the most pages a document may have to go into the request. A document
 *   stays in the session history and goes again with every later turn, about 300 tokens a page
 *   (probe P4, 3 December 2026); a long one would push the conversation out of the window.
 * - `documentInfo`: the kind of a document by its bytes and its page count, or null for bytes of
 *   no supported document.
 *
 * Key constructs:
 * - DeepSeek reports no page count and parses up to 1 000 pages (api-docs.deepseek.com/guides/
 *   document_parsing, 4 December 2026), so the count is ours: a PDF by its page tree (`pdf-lib`), a
 *   DOCX by the larger of `docProps/app.xml` and the length of its text, a PPTX by its slide parts
 *   (owner, 4 December 2026; review of part 2). The main part is found by `[Content_Types].xml`.
 * - Old DOC and PPT are OLE compound files without a readable page count: `legacy`, refused.
 * - The ZIP reader takes only what it needs and inflates no entry past a bound (a ZIP bomb).
 */
import zlib from "node:zlib";

import { PDFDocument } from "pdf-lib";

export const DOCUMENT_MAX_PAGES = 50;

export type DocumentKind = "docx" | "legacy" | "pdf" | "pptx";

export interface DocumentInfo {
  kind: DocumentKind;
  mediaType: string;
  /** Null when the count cannot be read (a broken PDF, an old DOC or PPT). */
  pages: number | null;
}

const MEDIA_TYPES: Readonly<Record<DocumentKind, string>> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  legacy: "application/x-cfb",
  pdf: "application/pdf",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** A page of an ordinary text document holds about this many characters. */
const CHARACTERS_PER_PAGE = 3_000;
/** No entry of an Office file is inflated past this (a ZIP bomb). */
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const COMPOUND_FILE_SIGNATURE = Buffer.from("d0cf11e0a1b11ae1", "hex");
/** The content types of the main parts and of a slide (ECMA-376 part 2, `[Content_Types].xml`). */
const WORD_MAIN =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const SLIDES_MAIN =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml";
const SLIDE = "application/vnd.openxmlformats-officedocument.presentationml.slide+xml";
/** The Word parts that hold the document's text: body, footnotes, endnotes, headers, footers, comments. */
const WORD_TEXT_PARTS: ReadonlySet<string> = new Set(
  ["document.main", "footnotes", "endnotes", "header", "footer", "comments"].map(
    (part) => `application/vnd.openxmlformats-officedocument.wordprocessingml.${part}+xml`,
  ),
);
/**
 * The text of a run (`<w:t>`, any prefix): styles, settings and the indentation between tags are no
 * text (a 20-page DOCX with indented XML came out at 51 pages). `[^<>]*` and `[^<]*` keep it linear.
 */
const TEXT_RUN = /<(?:[\w.-]+:)?t(?:\s[^<>]*)?>([^<]*)/gu;

export async function documentInfo(bytes: Uint8Array): Promise<DocumentInfo | null> {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // A PDF header may follow up to 1 KB of junk; readers accept it there.
  if (buffer.subarray(0, 1024).includes("%PDF-")) {
    return { kind: "pdf", mediaType: MEDIA_TYPES.pdf, pages: await pdfPages(bytes) };
  }
  if (buffer.subarray(0, 8).equals(COMPOUND_FILE_SIGNATURE)) {
    return { kind: "legacy", mediaType: MEDIA_TYPES.legacy, pages: null };
  }
  if (buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) return null;
  const entries = zipEntries(buffer);
  if (entries === null) return null;
  const types = partTypes(entryText(buffer, entries.get("[Content_Types].xml")), entries);
  const parts = (accept: (type: string) => boolean) =>
    [...types].filter(([, type]) => accept(type)).map(([name]) => name);
  const [wordMain] = parts((type) => type === WORD_MAIN);
  if (wordMain !== undefined) {
    // Footnotes, headers and comments count too: they hold text a stale `<Pages>` hides.
    const textParts = parts((type) => WORD_TEXT_PARTS.has(type));
    return {
      kind: "docx",
      mediaType: MEDIA_TYPES.docx,
      pages: docxPages(buffer, entries, wordMain, textParts),
    };
  }
  if (parts((type) => type === SLIDES_MAIN).length > 0) {
    return {
      kind: "pptx",
      mediaType: MEDIA_TYPES.pptx,
      pages: parts((type) => type === SLIDE).length,
    };
  }
  return null;
}

/**
 * The content type of every entry of the package (ECMA-376 part 2): its Override by part name or,
 * without one, the Default of its extension; part names and extensions compare without case.
 * A slide typed by a Default (`<Default Extension="xml" …slide+xml>`) counted no page at all.
 */
function partTypes(
  xml: string | null,
  entries: ReadonlyMap<string, ZipEntry>,
): Map<string, string> {
  if (xml === null) return new Map();
  const overrides = new Map<string, string>();
  const defaults = new Map<string, string>();
  // `[^<>]*` keeps the scan linear on unclosed tags.
  for (const [tag] of xml.matchAll(/<(?:Override|Default)\b[^<>]*>/gu)) {
    const type = attribute(tag, "ContentType");
    if (type === null) continue;
    const name = attribute(tag, "PartName");
    const extension = attribute(tag, "Extension");
    if (tag.startsWith("<Override") && name !== null)
      overrides.set(name.replace(/^\//u, "").toLowerCase(), type);
    else if (tag.startsWith("<Default") && extension !== null)
      defaults.set(extension.toLowerCase(), type);
  }
  const types = new Map<string, string>();
  for (const name of entries.keys()) {
    if (name === "[Content_Types].xml" || name.endsWith("/")) continue;
    const lower = name.toLowerCase();
    const type = overrides.get(lower) ?? defaults.get(lower.slice(lower.lastIndexOf(".") + 1));
    if (type !== undefined) types.set(name, type);
  }
  return types;
}

function attribute(tag: string, name: string): string | null {
  return (
    new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "u")
      .exec(tag)
      ?.slice(1)
      .find((value) => value !== undefined) ?? null
  );
}

async function pdfPages(bytes: Uint8Array): Promise<number | null> {
  try {
    const document = await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      throwOnInvalidObject: false,
      updateMetadata: false,
    });
    const pages = document.getPageCount();
    return pages > 0 ? pages : null;
  } catch {
    return null;
  }
}

/**
 * The larger of the pages Word stated and an estimate from the text of all its text parts: a
 * generator may leave its template's count in `docProps/app.xml` (review of part 2, 4 December
 * 2026).
 */
function docxPages(
  buffer: Buffer,
  entries: ReadonlyMap<string, ZipEntry>,
  main: string,
  textParts: readonly string[],
): number | null {
  let characters = 0;
  // `textParts` holds the main part too; an unreadable main part means no count at all.
  for (const part of textParts) {
    const xml = entryText(buffer, entries.get(part));
    if (xml === null && part === main) return null;
    for (const [, run] of (xml ?? "").matchAll(TEXT_RUN)) characters += run?.length ?? 0;
  }
  const estimate = Math.max(1, Math.ceil(characters / CHARACTERS_PER_PAGE));
  const properties = entryText(buffer, entries.get("docProps/app.xml"));
  const stated = Number(properties?.match(/<Pages>(\d+)<\/Pages>/u)?.[1] ?? 0);
  return Math.max(stated, estimate);
}

interface ZipEntry {
  compressedSize: number;
  localHeaderOffset: number;
  method: number;
}

/** The entries of a ZIP by its central directory; null when the archive is not readable. */
function zipEntries(buffer: Buffer): Map<string, ZipEntry> | null {
  // The end record sits in the last 22 bytes plus a comment of up to 64 KB.
  const searchFrom = Math.max(0, buffer.length - 22 - 0xffff);
  let end = -1;
  for (let at = buffer.length - 22; at >= searchFrom; at -= 1) {
    if (buffer.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) return null;
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const entries = new Map<string, ZipEntry>();
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== 0x02014b50) return null;
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const name = buffer.toString("utf8", at + 46, at + 46 + nameLength);
    entries.set(name, {
      compressedSize: buffer.readUInt32LE(at + 20),
      localHeaderOffset: buffer.readUInt32LE(at + 42),
      method: buffer.readUInt16LE(at + 10),
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function entryText(buffer: Buffer, entry: ZipEntry | undefined): string | null {
  if (entry === undefined) return null;
  const local = entry.localHeaderOffset;
  if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) return null;
  const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
  const data = buffer.subarray(start, start + entry.compressedSize);
  try {
    if (entry.method === 0) return data.toString("utf8");
    if (entry.method !== 8) return null;
    return zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES }).toString("utf8");
  } catch {
    return null;
  }
}
