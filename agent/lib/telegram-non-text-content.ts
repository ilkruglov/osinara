/**
 * What a Telegram message carries besides text, as the model reads it (plan
 * 2026-12-08-product-fixes).
 *
 * Exports:
 * - `TelegramNonTextContent`: the description that goes into `<current_telegram_message>` as
 *   `nonTextContent`.
 * - `telegramNonTextContent`: the description of a message, or null when the model already sees
 *   what it carries.
 *
 * Key constructs:
 * - Eve reads only text and captions: for a sticker, a poll or a die the model got an empty message
 *   and could not tell what came (owner: «Показывать, что пришло»). A photo, a document and a voice
 *   reach the model otherwise (the image, the file, the transcript) and are not described here.
 * - A contact goes with its name and number, a location with its coordinates, in every chat (owner:
 *   «Имя и номер везде», «С координатами»). A private location is the message text already
 *   (`telegram-location-message.ts`): described again, it would be read twice.
 * - Strings come from people: each is flattened to one line and bounded, a poll to ten options. A
 *   field a message did not carry stays undefined and drops out of the JSON the model reads.
 */
import type { TelegramMessage } from "eve/channels/telegram";

import { clipText, flattenDisplayText, sliceText } from "./display-text.js";
import { asRecord } from "./json-value.js";

const TEXT_LIMIT = 200;
const POLL_QUESTION_LIMIT = 300;
const POLL_OPTION_LIMIT = 100;
const POLL_OPTIONS = 10;

export type TelegramNonTextContent =
  | { kind: "animation" | "story" }
  | { durationSeconds?: number; kind: "video" | "video_note" }
  | { durationSeconds?: number; kind: "audio"; performer?: string; title?: string }
  | { kind: "contact"; name?: string; phoneNumber?: string }
  | { emoji: string; kind: "dice"; value: number }
  | { emoji?: string; kind: "sticker" }
  | { kind: "game"; title?: string }
  | { kind: "location"; latitude: number; live?: true; longitude: number }
  | { kind: "poll"; options: string[]; question: string }
  | { address?: string; kind: "venue"; latitude?: number; longitude?: number; title?: string };

function text(value: unknown, limit = TEXT_LIMIT): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = flattenDisplayText(value);
  return line ? clipText(line, limit) : undefined;
}

/**
 * An emoji as Telegram sent it: flattening would split one joined of several (❤️‍🔥) at its
 * zero-width joiner. JSON escaping covers the rest.
 */
function emoji(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? sliceText(value.trim(), 32) : undefined;
}

/** A duration as Telegram sends it, in whole seconds. */
export function telegramSeconds(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function coordinates(value: unknown): { latitude: number; longitude: number } | null {
  const location = asRecord(value);
  const latitude = location?.latitude;
  const longitude = location?.longitude;
  return typeof latitude === "number" &&
    typeof longitude === "number" &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180
    ? { latitude, longitude }
    : null;
}

function poll(raw: Record<string, unknown>): TelegramNonTextContent | null {
  const value = asRecord(raw.poll);
  const question = text(value?.question, POLL_QUESTION_LIMIT);
  if (!value || !question) return null;
  const options = (Array.isArray(value.options) ? value.options : [])
    .map((option) => text(asRecord(option)?.text, POLL_OPTION_LIMIT))
    .filter((option): option is string => option !== undefined)
    .slice(0, POLL_OPTIONS);
  return { kind: "poll", options, question };
}

function contact(raw: Record<string, unknown>): TelegramNonTextContent | null {
  const value = asRecord(raw.contact);
  if (!value) return null;
  const name = text([value.first_name, value.last_name].filter((part) => part).join(" "));
  return { kind: "contact", name, phoneNumber: text(value.phone_number, 50) };
}

function place(message: Pick<TelegramMessage, "chat" | "raw">): TelegramNonTextContent | null {
  // A private location is already its text: coordinates there go to the model once.
  if (message.chat.type === "private") return null;
  const venue = asRecord(message.raw.venue);
  if (venue) {
    return {
      address: text(venue.address),
      kind: "venue",
      ...coordinates(venue.location),
      title: text(venue.title),
    };
  }
  const location = asRecord(message.raw.location);
  const at = coordinates(location);
  if (!at) return null;
  return {
    kind: "location",
    ...at,
    ...(typeof location?.live_period === "number" ? { live: true } : {}),
  };
}

export function telegramNonTextContent(
  message: Pick<TelegramMessage, "chat" | "raw">,
): TelegramNonTextContent | null {
  const raw = message.raw;
  const field = (name: string) => asRecord(raw[name]);
  if (field("sticker")) return { emoji: emoji(field("sticker")?.emoji), kind: "sticker" };
  // Checked before the document: Telegram sends an animation with a `document` field too.
  if (field("animation")) return { kind: "animation" };
  for (const kind of ["video", "video_note"] as const) {
    if (field(kind)) return { durationSeconds: telegramSeconds(field(kind)?.duration), kind };
  }
  const audio = field("audio");
  if (audio) {
    return {
      durationSeconds: telegramSeconds(audio.duration),
      kind: "audio",
      performer: text(audio.performer),
      title: text(audio.title),
    };
  }
  const dice = field("dice");
  if (dice && typeof dice.value === "number") {
    return { emoji: emoji(dice.emoji) ?? "🎲", kind: "dice", value: dice.value };
  }
  if (field("game")) return { kind: "game", title: text(field("game")?.title) };
  if (field("story")) return { kind: "story" };
  return poll(raw) ?? contact(raw) ?? place(message);
}
