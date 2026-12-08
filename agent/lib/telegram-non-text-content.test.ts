/**
 * What a message without text carries, as the model reads it (plan 2026-12-08-product-fixes).
 *
 * Constructs covered:
 * - `telegramNonTextContent`: a sticker, an animation, a video and a video note, an audio, a poll, a
 *   die, a game, a story, a contact (name and number), a venue and a location with coordinates in a
 *   group; nothing for text, a photo, a document or a voice, and nothing for a private location
 *   (its coordinates are the message text already). Untrusted strings are bounded.
 */
import { parseTelegramUpdate } from "eve/channels/telegram";
import { describe, expect, it } from "vitest";

import { telegramNonTextContent } from "./telegram-non-text-content.js";

function message(raw: Record<string, unknown>, chat: "group" | "private" = "group") {
  const parsed = parseTelegramUpdate({
    message: {
      chat:
        chat === "group"
          ? { id: -100, title: "Семья", type: "supergroup" }
          : { id: 101, type: "private" },
      date: 1,
      from: { first_name: "Анна", id: 101, is_bot: false },
      message_id: 1,
      ...raw,
    },
    update_id: 1,
  });
  if (parsed?.kind !== "message") {
    throw new Error("AGENT_TEST_TELEGRAM_UPDATE_INVALID: Не создано тестовое сообщение");
  }
  return parsed.message;
}

describe("telegramNonTextContent", () => {
  it.each<[string, Record<string, unknown>, unknown]>([
    ["sticker", { sticker: { emoji: "😂", file_id: "s" } }, { emoji: "😂", kind: "sticker" }],
    [
      "sticker whose emoji is joined of several",
      { sticker: { emoji: "❤️‍🔥", file_id: "s" } },
      { emoji: "❤️‍🔥", kind: "sticker" },
    ],
    [
      "animation, which Telegram also sends as a document",
      { animation: { duration: 3, file_id: "a" }, document: { file_id: "a" } },
      { kind: "animation" },
    ],
    ["video", { video: { duration: 12, file_id: "v" } }, { durationSeconds: 12, kind: "video" }],
    [
      "video note",
      { video_note: { duration: 8, file_id: "n" } },
      { durationSeconds: 8, kind: "video_note" },
    ],
    [
      "audio",
      { audio: { duration: 200, file_id: "m", performer: "Кино", title: "Группа крови" } },
      { durationSeconds: 200, kind: "audio", performer: "Кино", title: "Группа крови" },
    ],
    [
      "poll",
      {
        poll: {
          id: "p",
          options: [{ text: "Дача" }, { text: "Море" }],
          question: "Куда едем?",
        },
      },
      { kind: "poll", options: ["Дача", "Море"], question: "Куда едем?" },
    ],
    ["die", { dice: { emoji: "🎲", value: 6 } }, { emoji: "🎲", kind: "dice", value: 6 }],
    ["game", { game: { title: "Змейка" } }, { kind: "game", title: "Змейка" }],
    ["story", { story: { chat: { id: 1 }, id: 5 } }, { kind: "story" }],
    [
      "contact",
      { contact: { first_name: "Сантехник", last_name: "Иван", phone_number: "+79990001122" } },
      { kind: "contact", name: "Сантехник Иван", phoneNumber: "+79990001122" },
    ],
    [
      "venue",
      {
        location: { latitude: 55.75, longitude: 37.61 },
        venue: {
          address: "Тверская, 1",
          location: { latitude: 55.75, longitude: 37.61 },
          title: "Кафе",
        },
      },
      { address: "Тверская, 1", kind: "venue", latitude: 55.75, longitude: 37.61, title: "Кафе" },
    ],
    [
      "location",
      { location: { latitude: 55.75, live_period: 900, longitude: 37.61 } },
      { kind: "location", latitude: 55.75, live: true, longitude: 37.61 },
    ],
  ])("describes a %s in a group", (_case, raw, expected) => {
    expect(telegramNonTextContent(message(raw))).toEqual(expected);
  });

  it.each<[string, Record<string, unknown>]>([
    ["text", {}],
    ["photo", { photo: [{ file_id: "p" }] }],
    ["document", { document: { file_id: "d" } }],
    ["voice", { voice: { file_id: "v" } }],
  ])("describes nothing for a %s", (_case, raw) => {
    expect(telegramNonTextContent(message(raw))).toBeNull();
  });

  it("leaves a private location to its text", () => {
    expect(
      telegramNonTextContent(message({ location: { latitude: 1, longitude: 2 } }, "private")),
    ).toBeNull();
  });

  it("bounds the strings a person wrote", () => {
    const content = telegramNonTextContent(
      message({
        poll: {
          options: Array.from({ length: 15 }, () => ({ text: "в".repeat(300) })),
          question: "к".repeat(1_000),
        },
      }),
    );

    expect(content).toMatchObject({ kind: "poll" });
    const poll = content as { options: string[]; question: string };
    expect(poll.question.length).toBeLessThanOrEqual(300);
    expect(poll.options).toHaveLength(10);
    expect(poll.options.every((option) => option.length <= 100)).toBe(true);
  });
});
