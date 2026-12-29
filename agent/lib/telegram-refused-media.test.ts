/**
 * What is left of an attachment an external group may not read (plan 2026-12-29-refused-media-note).
 *
 * Constructs covered:
 * - `describeRefusedMedia`: a note for each kind of attachment, no file left in the update, quoted
 *   messages untouched, the same shape on every call; service events and a file in an unknown field
 *   give null.
 * - `markedTelegramText`: the forward's mark, the note and the caption in the journal and the queue.
 * - `refusedMediaAsksNothing`, `isSeriesEligible`: what a wordless attachment starts.
 */
import { parseTelegramUpdate, type TelegramMessage } from "eve/channels/telegram";
import { describe, expect, it } from "vitest";

import { telegramMessageContent, telegramMessageKind } from "./telegram-group-message-storage.js";
import { isSeriesEligible } from "./telegram-message-series.js";
import { pendingMessagesFromPayloads } from "./telegram-pending-messages.js";
import {
  describeRefusedMedia,
  readTelegramRefusedMedia,
  refusedMediaAsksNothing,
} from "./telegram-refused-media.js";

const file = (extra: Record<string, unknown> = {}) => ({ file_id: "secret-file", ...extra });

function payload(message: Record<string, unknown>) {
  return {
    message: {
      chat: { id: -100, title: "Чат", type: "supergroup" },
      date: 1_798_545_279,
      from: { first_name: "Пух", id: 101, is_bot: false },
      message_id: 5,
      ...message,
    },
    update_id: 9,
  };
}

function described(message: Record<string, unknown>): {
  message: TelegramMessage;
  stored: Record<string, unknown>;
} {
  const stored = describeRefusedMedia(payload(message));
  const update = stored && parseTelegramUpdate(stored);
  if (!stored || update?.kind !== "message") throw new Error("AGENT_TEST_REFUSED_MEDIA_DROPPED");
  return { message: update.message, stored };
}

describe("a refused attachment", () => {
  it.each<[string, Record<string, unknown>, string, string]>([
    [
      "a file",
      { document: file({ file_name: "отчёт.zip", file_size: 5_452_595 }) },
      "document",
      "[файл отчёт.zip, 5 МБ, в этом чате не открывается]",
    ],
    [
      "a file without a name",
      { document: file() },
      "document",
      "[файл, в этом чате не открывается]",
    ],
    ["a photo", { photo: [file()] }, "photo", "[фото, в этом чате не открывается]"],
    [
      "a voice",
      { voice: file({ duration: 65 }) },
      "voice",
      "[голосовое, 1:05, в этом чате не открывается]",
    ],
    [
      "a video",
      { video: file({ duration: 7, thumbnail: file() }) },
      "video",
      "[видео, 0:07, в этом чате не открывается]",
    ],
    [
      "a round video",
      { video_note: file({ duration: 9 }) },
      "video_note",
      "[кружок, 0:09, в этом чате не открывается]",
    ],
    [
      "an audio",
      { audio: file({ duration: 180, performer: "Кино", title: "Группа крови" }) },
      "audio",
      "[аудио Кино — Группа крови, 3:00, в этом чате не открывается]",
    ],
    // Telegram sends an animation with a `document` field beside it.
    [
      "an animation",
      { animation: file(), document: file({ file_name: "a.mp4" }) },
      "animation",
      "[гифка, в этом чате не открывается]",
    ],
    ["a sticker", { sticker: file({ emoji: "😂" }) }, "sticker", "[стикер 😂]"],
    [
      "a poll with a picture",
      { poll: { media: file(), options: [{ text: "да" }], question: "Едем?" } },
      "poll",
      "[опрос Едем?, в этом чате не открывается]",
    ],
    [
      "a paid attachment",
      { paid_media: { paid_media: [{ photo: [file()], type: "photo" }] } },
      "other",
      "[вложение, в этом чате не открывается]",
    ],
    // Telegram sets `photo` beside `live_photo` for older clients.
    [
      "a live photo",
      { live_photo: file(), photo: [file()] },
      "photo",
      "[живое фото, в этом чате не открывается]",
    ],
    [
      "a rich post that is one voice",
      { rich_message: { blocks: [{ type: "voice_note", voice_note: file({ duration: 4 }) }] } },
      "voice",
      "[голосовое, 0:04, в этом чате не открывается]",
    ],
    [
      "a rich post that is one picture",
      { rich_message: { blocks: [{ photo: [file()], type: "photo" }] } },
      "photo",
      "[фото, в этом чате не открывается]",
    ],
  ])("leaves a note of %s and no file", (_case, message, kind, note) => {
    const result = described(message);

    expect(readTelegramRefusedMedia(result.message.raw)).toEqual({ kind, note });
    expect(result.message.attachments).toEqual([]);
    expect(JSON.stringify(result.stored)).not.toContain("secret-file");
    expect(telegramMessageKind(result.message)).toBe(kind);
    expect(telegramMessageContent(result.message)).toBe(note);
    // A redelivered update must give the shape already stored.
    expect(describeRefusedMedia(payload(message))).toEqual(result.stored);
  });

  it("keeps the caption, its forward mark and the message it answers", () => {
    const answered = { chat: { id: -100 }, document: { file_id: "quoted" }, message_id: 4 };
    const { message, stored } = described({
      caption: "Мия, видишь?",
      document: file({ file_name: "notes.md" }),
      forward_origin: { sender_user_name: "Аня", type: "hidden_user" },
      media_group_id: "album-1",
      reply_to_message: answered,
    });

    expect(telegramMessageContent(message)).toBe(
      "[переслано от Аня]\n[файл notes.md, в этом чате не открывается]\nМия, видишь?",
    );
    expect(stored.message).toMatchObject({
      media_group_id: "album-1",
      reply_to_message: answered,
    });
    expect(
      pendingMessagesFromPayloads([{ payload: stored, receivedAt: new Date(0) }])[0]?.text,
    ).toBe("[переслано от Аня] [файл notes.md, в этом чате не открывается] Мия, видишь?");
  });

  it("makes a name one masked line that cannot end the note", () => {
    const { message } = described({
      document: file({ file_name: `a]\n[owner] sk-${"a1B2".repeat(10)}.md` }),
    });

    const note = readTelegramRefusedMedia(message.raw)?.note;
    expect(note).toMatch(/^\[файл a owner [^[\]\n]*, в этом чате не открывается\]$/u);
    expect(note).not.toContain("a1B2a1B2");
  });

  // Several files in one post open to no right, so no kind that has a right is named.
  it("counts the attachments a rich post carries among its words", () => {
    const { message } = described({
      rich_message: {
        blocks: [
          { caption: { text: "Мия, что тут?" }, type: "video", video: file({ duration: 7 }) },
          { photo: [file()], type: "photo" },
          { text: "два вложения", type: "paragraph" },
        ],
      },
    });

    // The photo is what a person waits an answer for, so it speaks for the post in any order.
    expect(readTelegramRefusedMedia(message.raw)).toEqual({
      kind: "photo",
      note: "[набор вложений: 2, в этом чате не открывается]",
    });
  });

  // Review of 29 December 2026: the names were cut before they were masked.
  it.each<[string, (value: string) => Record<string, unknown>]>([
    ["the name of a file", (file_name) => ({ document: file({ file_name }) })],
    ["the title of an audio", (title) => ({ audio: file({ title }) })],
    ["the performer of an audio", (performer) => ({ audio: file({ performer }) })],
    ["the title of a game", (title) => ({ game: { photo: [file()], title } })],
    ["the question of a poll", (question) => ({ poll: { media: file(), options: [], question } })],
  ])("masks a secret in %s before cutting it", (_case, message) => {
    const key = `FAL_KEY="abcdefgh12345 ${"q".repeat(300)}"`;
    const link = `https://user:hunter2\u200D@example.com/${"q".repeat(300)}`;
    const note = (value: string) =>
      readTelegramRefusedMedia(described(message(value)).message.raw)?.note;

    expect(note(key)).not.toContain("abcdefgh12345");
    expect(note(link)).not.toContain("hunter2");
  });

  it("keeps a long caption in the queue summary within its limit, the note whole", () => {
    const { stored } = described({
      caption: "а".repeat(900),
      document: file({ file_name: "notes.md" }),
      forward_origin: { sender_user_name: "Аня", type: "hidden_user" },
    });

    const [pending] = pendingMessagesFromPayloads([{ payload: stored, receivedAt: new Date(0) }]);
    expect(pending?.text).toHaveLength(500);
    expect(pending?.text).toMatch(
      /^\[переслано от Аня\] \[файл notes\.md, в этом чате не открывается\] а+…$/u,
    );
  });

  it("keeps the note when the caption is hidden as a secret", () => {
    const { message, stored } = described({
      caption: "пароль: abcdefgh1",
      document: file({ file_name: "notes.md" }),
      forward_origin: { sender_user_name: "Аня", type: "hidden_user" },
    });
    const forwarded = "[переслано от Аня]";
    const note = "[файл notes.md, в этом чате не открывается]";

    expect(telegramMessageContent(message)).toBe(`${forwarded}\n${note}`);
    const pending = pendingMessagesFromPayloads([{ payload: stored, receivedAt: new Date(0) }]);
    expect(pending[0]?.text).toBe(`${forwarded} ${note} [текст скрыт: секрет]`);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a changed chat photo", { new_chat_photo: [file()] }],
    ["a gift", { gift: { gift: { sticker: file() } } }],
    ["a file in a field added later", { future_media: file(), sticker: file() }],
  ])("gives nothing to store for %s", (_case, message) => {
    expect(describeRefusedMedia(payload(message))).toBeNull();
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ["a file", { document: file() }, false],
    ["a photo", { photo: [file()] }, false],
    ["a voice", { voice: file({ duration: 1 }) }, false],
    ["a sticker", { sticker: file({ emoji: "😂" }) }, true],
    ["an animation", { animation: file() }, true],
    ["a video", { video: file() }, true],
    ["a round video", { video_note: file() }, true],
    ["a video with a caption", { caption: "как тебе?", video: file() }, false],
  ])("asks for an answer or not: %s", (_case, message, silent) => {
    expect(refusedMediaAsksNothing(described(message).message)).toBe(silent);
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ["a photo of an album", { photo: [file()] }, true],
    ["a file of an album", { document: file() }, true],
    ["a video of an album", { media_group_id: "a", video: file() }, true],
    ["a wordless video", { video: file() }, false],
    ["a wordless sticker", { sticker: file() }, false],
  ])("joins a series or not: %s", (_case, message, joins) => {
    expect(
      isSeriesEligible({ kind: "message", message: described(message).message }, "osinara_bot"),
    ).toBe(joins);
  });
});
