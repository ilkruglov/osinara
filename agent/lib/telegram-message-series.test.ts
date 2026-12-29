/**
 * Message series tests.
 *
 * Constructs covered:
 * - Messages with a personal sender may form a series: text, photos, image and text files, and
 *   forwards (an album and the text after it are one turn, 25 November 2026).
 * - Replies and mentions aimed at someone else (in the text or the caption, also without a
 *   username or quoting another chat), commands, voice and other media stay alone; a forum topic's
 *   root is no reply, so topics have series too (plan 2026-12-08-product-fixes).
 * - A series continues only for the same author in the same chat and topic.
 * - The series marker survives the raw-message transport and rejects malformed shapes.
 */
import { parseTelegramUpdate } from "eve/channels/telegram";
import { describe, expect, it } from "vitest";

import {
  continuesSeries,
  isSeriesEligible,
  readTelegramSeriesMarker,
  withSeriesMarker,
} from "./telegram-message-series.js";

const BOT = "family_agent";
const PHOTO = [{ file_id: "p", file_unique_id: "u", height: 1, width: 1 }];
/** A message in forum topic 7: Telegram makes it a reply to the topic's first message. */
const TOPIC = {
  is_topic_message: true,
  message_thread_id: 7,
  reply_to_message: {
    chat: { id: -100, type: "supergroup" },
    date: 1,
    forum_topic_created: { icon_color: 1, name: "Дача" },
    from: { first_name: "Анна", id: 101, is_bot: false },
    message_id: 7,
  },
};

function update(message: Record<string, unknown>, updateId = 1) {
  const parsed = parseTelegramUpdate({
    message: {
      chat: { id: -100, title: "Группа", type: "supergroup" },
      date: 1_700_000_000,
      from: { first_name: "Анна", id: 101, is_bot: false, username: "anna" },
      message_id: updateId,
      text: "обычный текст",
      ...message,
    },
    update_id: updateId,
  });
  if (!parsed)
    throw new Error("AGENT_TEST_TELEGRAM_UPDATE_INVALID: Не создано тестовое обновление");
  return parsed;
}

describe("isSeriesEligible", () => {
  it("accepts a plain text message from a person or another bot", () => {
    expect(isSeriesEligible(update({}), BOT)).toBe(true);
    expect(
      isSeriesEligible(
        update({ from: { first_name: "Osinara", id: 7, is_bot: true, username: "osinara_bot" } }),
        BOT,
      ),
    ).toBe(true);
    expect(isSeriesEligible(update({ chat: { id: 101, type: "private" } }), BOT)).toBe(true);
  });

  it("accepts a reply to this bot and a mention of this bot only", () => {
    expect(
      isSeriesEligible(
        update({
          reply_to_message: {
            chat: { id: -100, type: "supergroup" },
            date: 1,
            from: { first_name: "Мия", id: 9, is_bot: true, username: BOT },
            message_id: 5,
            text: "ответ",
          },
        }),
        BOT,
      ),
    ).toBe(true);
    expect(isSeriesEligible(update({ text: `@${BOT} привет` }), BOT)).toBe(true);
  });

  it.each([
    [
      "reply to someone else",
      {
        reply_to_message: {
          chat: { id: -100, type: "supergroup" },
          date: 1,
          from: { first_name: "Боря", id: 102, is_bot: false },
          message_id: 5,
          text: "х",
        },
      },
    ],
    ["mention of someone else", { text: "@osinara_bot привет" }],
    ["slash command", { text: "/start" }],
    ["voice", { text: "", voice: { file_id: "v", file_size: 1, mime_type: "audio/ogg" } }],
    [
      "video",
      {
        text: undefined,
        video: { duration: 1, file_id: "v", file_unique_id: "vu", height: 1, width: 1 },
      },
    ],
    [
      "caption naming someone else",
      { caption: "@osinara_bot смотри", photo: PHOTO, text: undefined },
    ],
    [
      "channel post",
      {
        from: { first_name: "Channel", id: 136817688, is_bot: true, username: "Channel_Bot" },
        sender_chat: { id: -1001, title: "Канал", type: "channel" },
      },
    ],
    ["empty text", { text: "   " }],
    [
      "mention of someone without a username",
      {
        entities: [
          {
            length: 5,
            offset: 0,
            type: "text_mention",
            user: { first_name: "Борис", id: 202, is_bot: false },
          },
        ],
        text: "Борис, а у тебя?",
      },
    ],
    [
      "reply quoting another chat",
      {
        external_reply: {
          origin: {
            date: 1,
            sender_user: { first_name: "Боря", id: 102, is_bot: false },
            type: "user",
          },
        },
      },
    ],
    [
      "reply to someone else inside a topic",
      {
        ...TOPIC,
        reply_to_message: {
          chat: { id: -100, type: "supergroup" },
          date: 1,
          from: { first_name: "Боря", id: 102, is_bot: false },
          message_id: 9,
          text: "х",
        },
      },
    ],
  ])("keeps %s out of a series", (_name, overrides) => {
    expect(isSeriesEligible(update(overrides), BOT)).toBe(false);
  });

  // 25 November 2026: Zhenya sent photos in albums of three and four, and each photo started its
  // own turn; the answers came out of order and each said it would wait for the rest.
  it.each([
    ["photo without a caption", { photo: PHOTO, text: undefined }],
    ["photo with a caption", { caption: "вот я", photo: PHOTO, text: undefined }],
    [
      "image file",
      {
        document: {
          file_id: "d",
          file_name: "a.jpg",
          file_unique_id: "du",
          mime_type: "image/jpeg",
        },
        text: undefined,
      },
    ],
    [
      "text file",
      {
        document: {
          file_id: "t",
          file_name: "a.txt",
          file_unique_id: "tu",
          mime_type: "text/plain",
        },
        text: undefined,
      },
    ],
    [
      "forward",
      {
        forward_origin: {
          date: 1,
          sender_user: { first_name: "Х", id: 3, is_bot: false },
          type: "user",
        },
      },
    ],
  ])("lets a %s into a series", (_name, overrides) => {
    expect(isSeriesEligible(update(overrides), BOT)).toBe(true);
  });

  // Plan 2026-12-03, part 2: a document goes into the request of its own message's turn only; inside
  // a series it would start no turn and never reach the model.
  it("keeps a PDF, Word or PowerPoint file out of a series", () => {
    expect(
      isSeriesEligible(
        update({
          document: {
            file_id: "p",
            file_name: "contract.pdf",
            file_unique_id: "pu",
            mime_type: "application/pdf",
          },
          text: undefined,
        }),
        BOT,
      ),
    ).toBe(false);
  });

  // A forwarded post often ends with its channel's @name: those are the author's words, not the
  // sender's address to someone else (review, 26 November 2026).
  it("lets a forwarded post that names another account into a series", () => {
    expect(
      isSeriesEligible(
        update({
          chat: { id: 101, type: "private" },
          forward_origin: { chat: { id: -2, title: "Новости" }, type: "channel" },
          text: "Главное за день. Подписывайтесь: @moscow_news",
        }),
        BOT,
      ),
    ).toBe(true);
  });
});

describe("continuesSeries", () => {
  it("continues for the same author in the same chat and topic", () => {
    expect(continuesSeries(update({}, 1), update({ text: "и ещё" }, 2), BOT)).toBe(true);
    expect(
      continuesSeries(
        update({ is_topic_message: true, message_thread_id: 7 }, 1),
        update({ is_topic_message: true, message_thread_id: 7, text: "и ещё" }, 2),
        BOT,
      ),
    ).toBe(true);
  });

  it("reads a topic's root as no reply, so a topic has series and albums too", () => {
    expect(
      continuesSeries(
        update({ ...TOPIC, caption: "дача", photo: PHOTO, text: undefined }, 1),
        update({ ...TOPIC, photo: PHOTO, text: undefined }, 2),
        BOT,
      ),
    ).toBe(true);
    expect(continuesSeries(update(TOPIC, 1), update({ ...TOPIC, text: "и ещё" }, 2), BOT)).toBe(
      true,
    );
  });

  it.each([
    ["another author", { from: { first_name: "Боря", id: 102, is_bot: false } }],
    ["another chat", { chat: { id: -200, title: "Другая", type: "supergroup" } }],
    ["another topic", { is_topic_message: true, message_thread_id: 8 }],
    ["an ineligible message", { text: "/help" }],
  ])("stops at %s", (_name, overrides) => {
    expect(continuesSeries(update({}, 1), update(overrides, 2), BOT)).toBe(false);
  });
});

describe("series marker", () => {
  it("travels inside the raw message and reads back exactly", () => {
    const current = withSeriesMarker(update({}) as never, {
      addressed: true,
      followsUp: false,
      role: "current",
      telegramMessageIds: ["1", "2"],
      words: "вопрос",
    });
    expect(current.kind).toBe("message");
    if (current.kind !== "message") return;
    expect(current.message.text).toBe("обычный текст");
    expect(readTelegramSeriesMarker(current.message.raw)).toEqual({
      addressed: true,
      followsUp: false,
      role: "current",
      telegramMessageIds: ["1", "2"],
      words: "вопрос",
    });
    const context = withSeriesMarker(update({}) as never, { role: "context" });
    if (context.kind !== "message") return;
    expect(readTelegramSeriesMarker(context.message.raw)).toEqual({ role: "context" });
  });

  it("ignores an absent or malformed marker", () => {
    expect(readTelegramSeriesMarker({})).toBeNull();
    expect(readTelegramSeriesMarker({ osinara_series: "current" })).toBeNull();
    expect(readTelegramSeriesMarker({ osinara_series: { role: "current" } })).toBeNull();
    expect(
      readTelegramSeriesMarker({
        osinara_series: { addressed: true, role: "current", telegramMessageIds: ["x"] },
      }),
    ).toBeNull();
  });
});
