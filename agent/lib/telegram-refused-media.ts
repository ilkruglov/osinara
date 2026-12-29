/**
 * A message whose attachment an external group may not read (plan 2026-12-29-refused-media-note).
 *
 * Exports:
 * - `TelegramRefusedMedia`: what came, as the ingress wrote it into the stored update.
 * - `describeRefusedMedia`: the update to store instead: the words and a note, without the file; or
 *   null when the update is dropped whole, as every refused attachment was before.
 * - `readTelegramRefusedMedia`, `carriesRefusedMediaNote`: that note of a stored message, or null;
 *   whether a stored update has one.
 * - `markedTelegramText`, `unmarkedTelegramText`: a message's words as the model reads them, behind
 *   the mark of a forward and the note of a refused attachment; and the words alone again.
 * - `refusedMediaAsksNothing`: a wordless sticker, animation or video: in the feed, never a turn.
 *
 * Key constructs:
 * - The file stays out exactly as before: its field is removed at the ingress, so nothing after it
 *   can download, transcribe or look at it. Until 29 December 2026 the caption went with it, and
 *   Mia answered about a file sent to her that no file had come.
 * - Fail closed: an update that still names a file after its media fields are gone (a field Telegram
 *   added later), a service event and a payload without a message are dropped whole.
 * - The note depends on the update alone, so a redelivered update gives the same stored shape
 *   (`enqueue`).
 * - A file name and a title are people's words: masked, one line, no bracket that ends the note.
 */
import type { TelegramMessage } from "eve/channels/telegram";

import { asRecord, isRecord } from "./json-value.js";
import {
  containsTelegramFileReference,
  markName,
  TELEGRAM_MEDIA_FIELDS,
  telegramForwardMarker,
  telegramMessageText,
  withForwardMarker,
  withoutForwardMarker,
} from "./telegram-message-policy.js";
import {
  telegramNonTextContent,
  type TelegramNonTextContent,
  telegramSeconds,
} from "./telegram-non-text-content.js";
import { richMediaBlocks, withoutRichMediaBlocks } from "./telegram-rich-message.js";

const REFUSED_MEDIA_KEY = "osinara_refused_media";
const NAME_MAX_CHARACTERS = 100;
const CLOSED_HERE = "в этом чате не открывается";
/** A note with a name of someone's in it; no name holds a bracket or a line break (`markName`). */
const NOTE_PREFIX = new RegExp(`^\\[[^\\]\\n]*, ${CLOSED_HERE}\\]\\n?`, "u");

/** Service events carry files too, but nobody sent them as an attachment. */
const SERVICE_FIELDS = [
  "chat_shared",
  "gift",
  "new_chat_photo",
  "passport_data",
  "unique_gift",
  "users_shared",
] as const;
/** Messages quoted by this one keep their own files, as they do in any stored text message. */
const QUOTED_FIELDS: ReadonlySet<string> = new Set([
  "external_reply",
  "pinned_message",
  "reply_to_message",
]);
/** What a person sends expecting an answer even without a word (owner, 29 December 2026). */
const ANSWERED_WITHOUT_WORDS: ReadonlySet<string> = new Set(["document", "photo", "voice"]);

export interface TelegramRefusedMedia {
  kind: TelegramNonTextContent["kind"] | "document" | "other" | "photo" | "voice";
  note: string;
}

function duration(seconds: number | undefined): string | null {
  if (seconds === undefined) return null;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function size(bytes: unknown): string | null {
  if (typeof bytes !== "number" || !(bytes > 0)) return null;
  const kilobytes = Math.max(1, Math.round(bytes / 1024));
  return kilobytes < 1024 ? `${kilobytes} КБ` : `${Math.round(kilobytes / 1024)} МБ`;
}

const named = (label: string, name: string | null | undefined) =>
  name ? `${label} ${name}` : label;

/** The attachment fields of a message; an attachment inside a rich post stands as one of them. */
function carriedMedia(message: Record<string, unknown>): {
  more: number;
  raw: Record<string, unknown>;
} {
  const blocks = richMediaBlocks(message).map((block) => ({
    field: block.type === "voice_note" ? "voice" : String(block.type),
    value: block[String(block.type)],
  }));
  // Of several, one a person waits an answer for speaks for the post, whatever the order is.
  const shown = blocks.find(({ field }) => ANSWERED_WITHOUT_WORDS.has(field)) ?? blocks[0];
  if (!shown) return { more: 0, raw: message };
  return { more: blocks.length - 1, raw: { ...message, [shown.field]: shown.value } };
}

function refusedMedia(message: Record<string, unknown>): TelegramRefusedMedia {
  const { more, raw } = carriedMedia(message);
  const field = (name: string) => asRecord(raw[name]);
  // Masked before it is cut: a key cut in the middle is a key no rule recognizes.
  const name = (value: unknown) => markName(value, NAME_MAX_CHARACTERS);
  const media = (
    kind: TelegramRefusedMedia["kind"],
    label: string,
    ...details: (string | null)[]
  ): TelegramRefusedMedia => {
    // No right opens several files of one post, so the note names no kind that has a right.
    const what = more > 0 ? [`набор вложений: ${more + 1}`] : [label, ...details];
    return { kind, note: `[${[...what, CLOSED_HERE].filter(Boolean).join(", ")}]` };
  };
  // An animation comes with a `document` field too, so it is asked about first.
  const content = telegramNonTextContent({ chat: { id: "", type: "supergroup" }, raw });
  switch (content?.kind) {
    // Nothing to describe, or something without a file: the attachment is in the fields below.
    case undefined:
    case "contact":
    case "dice":
    case "location":
    case "venue":
      break;
    case "sticker":
      // Its emoji says all there is to know, so nothing about it stays closed.
      return { kind: "sticker", note: `[${named("стикер", content.emoji)}]` };
    case "animation":
      return media("animation", "гифка");
    case "video":
      return media("video", "видео", duration(content.durationSeconds));
    case "video_note":
      return media("video_note", "кружок", duration(content.durationSeconds));
    case "audio": {
      const title = [name(field("audio")?.performer), name(field("audio")?.title)];
      return media(
        "audio",
        named("аудио", title.filter(Boolean).join(" — ")),
        duration(content.durationSeconds),
      );
    }
    case "story":
      return media("story", "история");
    case "game":
      return media("game", named("игра", name(field("game")?.title)));
    case "poll":
      return media("poll", named("опрос", name(field("poll")?.question)));
  }
  const document = field("document");
  if (document) {
    return media("document", named("файл", name(document.file_name)), size(document.file_size));
  }
  const voice = field("voice");
  if (voice) return media("voice", "голосовое", duration(telegramSeconds(voice.duration)));
  // Telegram sets `photo` beside `live_photo`, which the right to pictures does not open.
  if (raw.live_photo !== undefined) return media("photo", "живое фото");
  if (raw.photo !== undefined) return media("photo", "фото");
  return media("other", "вложение");
}

export function describeRefusedMedia(
  payload: Record<string, unknown>,
): Record<string, unknown> | null {
  const message = asRecord(payload.message);
  if (!message || SERVICE_FIELDS.some((field) => Object.hasOwn(message, field))) return null;
  const kept = Object.fromEntries(
    Object.entries(message).filter(
      ([field, value]) =>
        !TELEGRAM_MEDIA_FIELDS.has(field) &&
        !(field === "poll" && containsTelegramFileReference(value)),
    ),
  );
  const described = withoutRichMediaBlocks({
    ...payload,
    message: { ...kept, [REFUSED_MEDIA_KEY]: refusedMedia(message) },
  });
  const own = Object.entries(described.message).filter(([field]) => !QUOTED_FIELDS.has(field));
  return own.some(([, value]) => containsTelegramFileReference(value)) ? null : described;
}

/** Whether a stored update is the described shape of a refused one. */
export function carriesRefusedMediaNote(payload: Record<string, unknown>): boolean {
  const message = asRecord(payload.message);
  return message !== null && readTelegramRefusedMedia(message) !== null;
}

export function readTelegramRefusedMedia(
  raw: Record<string, unknown>,
): TelegramRefusedMedia | null {
  const value = raw[REFUSED_MEDIA_KEY];
  return isRefusedMedia(value) ? value : null;
}

function isRefusedMedia(value: unknown): value is TelegramRefusedMedia {
  return isRecord(value) && typeof value.kind === "string" && typeof value.note === "string";
}

export function markedTelegramText(raw: Record<string, unknown>, text: string): string {
  const note = readTelegramRefusedMedia(raw)?.note ?? null;
  return withForwardMarker(telegramForwardMarker(raw), withForwardMarker(note, text));
}

/** The words without the names those marks carry (prompt evals read the model's envelope). */
export function unmarkedTelegramText(text: string): string {
  return withoutForwardMarker(text).replace(NOTE_PREFIX, "");
}

/** Whether a refused attachment came without a word and is not one a person waits an answer for. */
export function refusedMediaAsksNothing(message: TelegramMessage): boolean {
  const refused = readTelegramRefusedMedia(message.raw);
  return (
    refused !== null &&
    !ANSWERED_WITHOUT_WORDS.has(refused.kind) &&
    telegramMessageText(message).trim() === ""
  );
}
