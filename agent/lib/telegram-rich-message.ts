/**
 * Plain text of a Bot API rich message.
 *
 * Exports:
 * - `richMessagePlainText`: flattens `rich_message.blocks` of a raw Telegram message into text.
 * - `richQuotableText`: the message as Telegram counts quotable texts, for matching a quote.
 * - `richQuoteText`: the text of a quote chosen from a rich message (`quote.rich_texts`, one
 *   element per quoted block, joined by a line break as Telegram counts them).
 * - `withRichMessageText`: fills an inbound update's empty `text` from its rich blocks.
 * - `richMediaBlocks`: every attachment among its blocks.
 * - `richMessageMedia`: the one photo or document a rich message carries, in Telegram's shape.
 * - `normalizeRichMessage`: text from blocks plus that file lifted into `raw.photo` or
 *   `raw.document` and one Eve attachment, so the media gate, the vision path and the attachment
 *   import see a channel post exactly like an ordinary photo or file message.
 * - `richMediaIsLifted`: the raw message carries exactly the file lifted from its blocks.
 * - `withoutRichMediaBlocks`: a stored update whose file the chat may not read keeps the text
 *   (captions become paragraphs) and no file reference, so nothing can lift it again.
 *
 * Key constructs:
 * - Bot API 10.1 (June 2026) delivers rich messages in `message.rich_message`; `message.text` is
 *   absent or holds only a plain fallback. Eve 0.40.0 parses `text` and `caption` alone, so a
 *   collapsed "Полный ответ" from another bot arrived as an empty message. Block order is kept;
 *   a details block contributes its summary and its nested blocks; rich text given as parts
 *   (strings and link entities) is joined.
 */
import type { TelegramUpdate } from "eve/channels/telegram";
import { asRecord as record } from "./json-value.js";

type JsonRecord = Record<string, unknown>;

/**
 * RichText arrives as a string, as an array of parts, or as a typed object (`bold`, `url`, …) whose
 * `text` is itself RichText; a custom emoji reads as its `alternative_text`, a formula as its
 * `expression`. Only the readable text matters, so parts are joined in order; an array that was
 * ignored here dropped every paragraph with a link, a nested style or an emoji dropped its words.
 */
function richText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(richText).join("");
  const part = record(value);
  if (!part) return "";
  if (part.text !== undefined) return richText(part.text);
  // A button inside a text reads as its label.
  const button = record(part.button);
  if (button) return richText(button.text);
  if (typeof part.alternative_text === "string") return part.alternative_text;
  return typeof part.expression === "string" ? part.expression : "";
}

/**
 * How the texts of a message are read: as a reader sees them (a table row in one line, its caption
 * after it), or as Telegram counts quotable texts (each cell and the table's caption on its own,
 * the caption first), which quote positions and `quote.rich_texts` follow.
 */
type Form = "reader" | "telegram";

function blocksText(value: unknown, form: Form): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((block) => blockText(record(block), form));
}

/** The readable text of a rich text as a block's part, or nothing when it is empty. */
function texts(value: unknown): string[] {
  const text = richText(value);
  return text ? [text] : [];
}

/** A block's caption: its text, then its credit (`RichBlockCaption`); a bare rich text reads whole. */
function captionTexts(caption: unknown): string[] {
  const parts = record(caption);
  if (!parts || Array.isArray(caption)) return texts(caption);
  return [...texts(parts.text), ...texts(parts.credit)];
}

/** A table's rows: Bot API 10.4 sends `cells` as rows of cells, the earlier shape `rows[].cells`. */
function tableRows(block: JsonRecord): unknown[][] {
  const rows = Array.isArray(block.cells)
    ? block.cells
    : Array.isArray(block.rows)
      ? block.rows.map((row) => record(row)?.cells)
      : [];
  return rows.filter((cells): cells is unknown[] => Array.isArray(cells));
}

/**
 * The text of one block in the Bot API's shapes (10.4: `heading`, `pre`, `pullquote`, a table's
 * `cells`, a formula's `expression`, captions with their credit on media, collages, slideshows and
 * maps) and the earlier names this parser was written for. A key in a block left out here never
 * reached the secret check of a quote of it, and the quoted value came through open (repeat review,
 * 23 November 2026).
 */
function blockText(block: JsonRecord | null, form: Form): string[] {
  if (!block) return [];
  switch (block.type) {
    case "paragraph":
    case "heading":
    case "section_heading":
    case "pre":
    case "preformatted":
    case "footer":
    case "thinking":
      return texts(block.text);
    case "mathematical_expression":
      return texts(block.expression ?? block.text);
    case "details":
      return [...texts(block.summary ?? block.header), ...blocksText(block.blocks, form)];
    // Bot API 10.1 names a quotation block `blockquote`; the long names are kept for the earlier shape.
    case "blockquote":
    case "expandable_blockquote":
    case "block_quotation":
    case "expandable_block_quotation":
    case "pullquote":
    case "pull_quotation":
      return [...texts(block.text), ...blocksText(block.blocks, form), ...texts(block.credit)];
    case "list":
      return Array.isArray(block.items)
        ? block.items.flatMap((item) => {
            const entry = record(item);
            const text = richText(entry?.text);
            return text ? [text] : blocksText(entry?.blocks, form);
          })
        : [];
    case "table": {
      const rows = tableRows(block);
      if (form === "telegram") return [...texts(block.caption), ...rows.flat().flatMap(texts)];
      return [
        // A tab, not « | »: the password rule reads «Пароль:» and its value across white space only,
        // and a bar it stepped over hid Markdown tables naming a password column (owner, «Ячейки
        // через табуляцию», 23 November 2026).
        ...rows.flatMap((cells) => texts(cells.map(richText).filter(Boolean).join("\t"))),
        ...texts(block.caption),
      ];
    }
    case "collage":
    case "slideshow":
      return [...blocksText(block.blocks, form), ...captionTexts(block.caption)];
    case "animation":
    case "audio":
    case "photo":
    case "video":
    case "voice_note":
    case "document":
    case "map":
      return captionTexts(block.caption);
    default:
      return [];
  }
}

/**
 * A rich message as Telegram counts the quotable texts of it: each on its own, untrimmed, joined by
 * one line feed (Bot API, `TextQuote.position`, `quote_rich_texts`). A quote is matched against this.
 */
export function richQuotableText(raw: JsonRecord): string | null {
  const rich = record(raw.rich_message);
  if (!rich) return null;
  const quotable = blocksText(rich.blocks, "telegram").filter((part) => part !== "");
  return quotable.length > 0 ? quotable.join("\n") : null;
}

export function richQuoteText(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const text = value
    .map((part) => richText(part).trim())
    .filter(Boolean)
    .join("\n");
  return text || null;
}

/**
 * `separator` joins the blocks: an empty line by default, as a reader sees them; one line feed is
 * Telegram's own form, the one quote positions count in.
 */
export function richMessagePlainText(raw: JsonRecord, separator = "\n\n"): string | null {
  const rich = record(raw.rich_message);
  if (!rich) return null;
  // Blank lines around a part go, the indent of its first line stays (code keeps its shape).
  const fromBlocks = blocksText(rich.blocks, "reader")
    .map((part) => part.replace(/^(?:[ \t]*\n)+/u, "").trimEnd())
    .filter(Boolean)
    .join(separator);
  if (fromBlocks) return fromBlocks;
  return typeof rich.text === "string" && rich.text.trim() ? rich.text.trim() : null;
}

export function withRichMessageText(update: TelegramUpdate): TelegramUpdate {
  if (update.kind !== "message" || update.message.text.trim()) return update;
  const text = richMessagePlainText(update.message.raw);
  return text === null ? update : { ...update, message: { ...update.message, text } };
}

const RICH_MEDIA_BLOCKS = new Set([
  "animation",
  "audio",
  "document",
  "photo",
  "video",
  "voice_note",
]);

export type RichMessageMedia =
  { kind: "document"; document: JsonRecord } | { kind: "photo"; sizes: JsonRecord[] };

/** Container blocks nest further blocks: a details block, quotations, list items (Bot API 10.1). */
const NESTED_BLOCK_KEYS = ["blocks", "items"] as const;

/** Every block of a rich message, top level and nested, in reading order. */
function allBlocks(blocks: unknown): JsonRecord[] {
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap((entry) => {
    const block = record(entry);
    if (block === null) return [];
    return [block, ...NESTED_BLOCK_KEYS.flatMap((key) => allBlocks(block[key]))];
  });
}

function isMediaBlock(block: JsonRecord): boolean {
  return typeof block.type === "string" && RICH_MEDIA_BLOCKS.has(block.type);
}

/** The attachments among the blocks of a rich message, in reading order. */
export function richMediaBlocks(raw: JsonRecord): JsonRecord[] {
  return allBlocks(record(raw.rich_message)?.blocks).filter(isMediaBlock);
}

/**
 * The one photo or document of a rich message that embeds exactly one file. A voice, a video, an
 * audio or an animation block is never lifted: Eve has no reader for it and the chat keeps the text.
 */
export function richMessageMedia(raw: JsonRecord): RichMessageMedia | null {
  const media = richMediaBlocks(raw);
  if (media.length !== 1) return null;
  const block = media[0]!;
  if (block.type === "photo" && Array.isArray(block.photo)) {
    const sizes = block.photo.map(record);
    if (
      sizes.length === 0 ||
      sizes.some(
        (size) => size === null || typeof size.file_id !== "string" || size.file_id.length === 0,
      )
    )
      return null;
    return { kind: "photo", sizes: sizes as JsonRecord[] };
  }
  if (block.type === "document") {
    const document = record(block.document);
    if (document === null || typeof document.file_id !== "string" || document.file_id.length === 0)
      return null;
    return { document, kind: "document" };
  }
  return null;
}

function largestSize(sizes: readonly JsonRecord[]): JsonRecord {
  const area = (size: JsonRecord) =>
    (typeof size.width === "number" ? size.width : 0) *
    (typeof size.height === "number" ? size.height : 0);
  return sizes.reduce((best, size) => (area(size) > area(best) ? size : best), sizes[0]!);
}

/**
 * A channel post forwarded into a discussion group (23 October 2026, «Дизраптим») is one photo
 * block and paragraphs; Eve parses neither. The file becomes what an ordinary photo or document
 * message is, so the external media gate and the readers decide about it with their usual rules
 * (a picture by `inspect_workspace_image`, a text file by `import_telegram_attachment`), and the
 * text stands on its own whatever that decision is.
 */
export function normalizeRichMessage(update: TelegramUpdate): TelegramUpdate {
  const withText = withRichMessageText(update);
  if (withText.kind !== "message") return withText;
  const raw = withText.message.raw;
  if (
    raw.photo !== undefined ||
    raw.document !== undefined ||
    withText.message.attachments.length > 0
  )
    return withText;
  const media = richMessageMedia(raw);
  if (media === null) return withText;
  if (media.kind === "photo") {
    const best = largestSize(media.sizes);
    return {
      ...withText,
      message: {
        ...withText.message,
        attachments: [
          {
            fileId: best.file_id as string,
            ...(typeof best.file_unique_id === "string"
              ? { fileUniqueId: best.file_unique_id }
              : {}),
            ...(typeof best.height === "number" ? { height: best.height } : {}),
            kind: "photo",
            mediaType: "image/jpeg",
            ...(typeof best.file_size === "number" ? { size: best.file_size } : {}),
            ...(typeof best.width === "number" ? { width: best.width } : {}),
          },
        ],
        raw: { ...raw, photo: media.sizes },
      },
    };
  }
  const document = media.document;
  return {
    ...withText,
    message: {
      ...withText.message,
      attachments: [
        {
          fileId: document.file_id as string,
          ...(typeof document.file_name === "string" ? { fileName: document.file_name } : {}),
          ...(typeof document.file_unique_id === "string"
            ? { fileUniqueId: document.file_unique_id }
            : {}),
          kind: "document",
          ...(typeof document.mime_type === "string" ? { mediaType: document.mime_type } : {}),
          ...(typeof document.file_size === "number" ? { size: document.file_size } : {}),
        },
      ],
      raw: { ...raw, document },
    },
  };
}

/** True when `raw.photo` or `raw.document` is exactly the file lifted out of the rich blocks. */
export function richMediaIsLifted(raw: JsonRecord): boolean {
  const lifted = richMessageMedia(raw);
  if (lifted === null) return false;
  if (lifted.kind === "document") {
    return raw.photo === undefined && record(raw.document)?.file_id === lifted.document.file_id;
  }
  if (raw.document !== undefined || !Array.isArray(raw.photo)) return false;
  const ids = (list: readonly unknown[]) =>
    list
      .map((size) => record(size)?.file_id)
      .filter((id): id is string => typeof id === "string")
      .sort()
      .join("\u0000");
  return ids(lifted.sizes) === ids(raw.photo);
}

/**
 * The stored shape of a rich post whose file the chat may not read: every media block becomes a
 * paragraph with its caption, or disappears. The text still reaches the chat, and no later read
 * finds a file to lift, download or forward.
 */
export function withoutRichMediaBlocks<T extends JsonRecord>(payload: T): T {
  const message = record(payload.message);
  const rich = record(message?.rich_message);
  if (message === null || rich === null || !Array.isArray(rich.blocks)) return payload;
  return {
    ...payload,
    message: { ...message, rich_message: { ...rich, blocks: stripMediaBlocks(rich.blocks) } },
  };
}

function stripMediaBlocks(blocks: readonly unknown[]): unknown[] {
  return blocks.flatMap((entry) => {
    const block = record(entry);
    if (block === null) return [entry];
    if (isMediaBlock(block)) {
      return captionTexts(block.caption).map((text) => ({ text, type: "paragraph" }));
    }
    const nested = Object.fromEntries(
      NESTED_BLOCK_KEYS.filter((key) => Array.isArray(block[key])).map((key) => [
        key,
        stripMediaBlocks(block[key] as unknown[]),
      ]),
    );
    return [{ ...block, ...nested }];
  });
}
