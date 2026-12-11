/**
 * The follow-up window of a group whose mode continues a conversation (plan
 * 2026-12-08-product-fixes).
 *
 * Constructs covered:
 * - `createTelegramMessageHandler`: in mode `all`, a message that does not address Mia starts a
 *   turn marked `followUpWithoutAddress` only when she answered this person in the window; a reply
 *   to someone else, a mention of someone else, another bot, an addressed message and the
 *   addressed-only mode never look for the window.
 * - Every group turn a person starts is marked on its journal row as `addressed` or `follow_up`
 *   (the window's limit of answers in a row counts these marks); a message that starts no turn
 *   is not marked.
 */
import type { TelegramMessage } from "eve/channels/telegram";
import { describe, expect, it } from "vitest";

import {
  BOT_USERNAME,
  JOURNAL_ENTRY_ID,
  groupMessage,
  repositories,
  telegramContext,
} from "./telegram-on-message.test-fixtures.js";
import { TELEGRAM_SERIES_MARKER_KEY } from "./telegram-message-series.js";
import { createTelegramMessageHandler } from "./telegram-on-message.js";

function inGroup(
  messageMode: "addressed_only" | "all",
  type: "external" | "family_private" = "external",
) {
  const repository = repositories();
  repository.telegram.findGroup.mockResolvedValue({
    familyId: "family-1",
    groupId: "group-1",
    messageMode,
    telegramChatId: "group-101",
    toolAllowlist: [],
    type,
  });
  return repository;
}

describe("follow-up window", () => {
  it("starts a marked turn for the person Mia has just answered", async () => {
    const repository = inGroup("all");
    repository.followUps.answeredRecently.mockResolvedValue(true);
    const handler = createTelegramMessageHandler(repository);

    const result = await handler(telegramContext().context, groupMessage("а без яиц можно?"));

    expect(repository.followUps.answeredRecently).toHaveBeenCalledWith({
      at: new Date(1_700_000_000_000),
      beforeSequence: "1",
      groupId: "group-1",
      messageThreadId: null,
      telegramUserId: "telegram-101",
    });
    expect(repository.groupContext.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ followUpWithoutAddress: true }),
    );
    expect(repository.followUps.markTurn).toHaveBeenCalledExactlyOnceWith({
      address: "follow_up",
      entryId: JOURNAL_ENTRY_ID,
    });
    expect(result).not.toBeNull();
  });

  it("stays passive when Mia has not answered this person in the window", async () => {
    const repository = inGroup("all");
    const handler = createTelegramMessageHandler(repository);

    const result = await handler(telegramContext().context, groupMessage("а без яиц можно?"));

    expect(result).toBeNull();
    expect(repository.groupContext.prepare).not.toHaveBeenCalled();
    expect(repository.followUps.markTurn).not.toHaveBeenCalled();
    expect(repository.memoryReview.observePassiveMessage).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Partial<TelegramMessage>]>([
    [
      "a reply to someone else",
      {
        replyToMessage: {
          chat: { id: "group-101", type: "group" },
          from: { id: "telegram-202", isBot: false, username: "boris" },
          messageId: "5",
        },
      },
    ],
    ["a mention of someone else", { text: "@boris а ты как думаешь?" }],
    [
      "a mention of someone without a username",
      {
        raw: {
          date: 1_700_000_000,
          entities: [{ length: 5, offset: 0, type: "text_mention", user: { id: 202 } }],
        },
        text: "Борис, а ты?",
      },
    ],
    [
      "a reply to a message from elsewhere",
      { raw: { date: 1_700_000_000, external_reply: { origin: { type: "user" } } } },
    ],
    ["a service event", { raw: { date: 1_700_000_000, new_chat_title: "Дача" }, text: "" }],
    ["a command", { text: "/other" }],
    [
      "another bot",
      { from: { firstName: "Бот", id: "telegram-303", isBot: true, username: "other_bot" } },
    ],
  ])("never opens the window for %s", async (_case, change) => {
    const repository = inGroup("all");
    repository.followUps.answeredRecently.mockResolvedValue(true);
    const handler = createTelegramMessageHandler(repository);

    const result = await handler(telegramContext().context, {
      ...groupMessage("а без яиц можно?"),
      ...change,
    });

    expect(result).toBeNull();
    expect(repository.followUps.answeredRecently).not.toHaveBeenCalled();
  });

  // Only a family group journals a voice: an external one drops it before the window is looked at.
  it.each<[string, Partial<TelegramMessage>]>([
    ["without a caption", { caption: "" }],
    ["with a caption that does not address Mia", { caption: "смотри" }],
  ])("never opens the window for a voice nobody transcribed, %s", async (_case, change) => {
    const repository = inGroup("all", "family_private");
    repository.followUps.answeredRecently.mockResolvedValue(true);
    const handler = createTelegramMessageHandler(repository);

    const result = await handler(telegramContext().context, {
      ...groupMessage(""),
      raw: { date: 1_700_000_000, voice: { file_id: "voice-1" } },
      text: "",
      ...change,
    });

    expect(result).toBeNull();
    expect(repository.followUps.answeredRecently).not.toHaveBeenCalled();
  });

  it("reads a topic's root as no reply, so the window works in forum topics", async () => {
    const repository = inGroup("all");
    repository.followUps.answeredRecently.mockResolvedValue(true);
    const handler = createTelegramMessageHandler(repository);

    await handler(telegramContext().context, {
      ...groupMessage("а ещё?"),
      messageThreadId: 42,
      raw: { date: 1_700_000_000, is_topic_message: true, message_thread_id: 42 },
      replyToMessage: {
        chat: { id: "group-101", type: "group" },
        from: { id: "telegram-101", isBot: false, username: "anna" },
        messageId: "42",
      },
    });

    expect(repository.followUps.answeredRecently).toHaveBeenCalledWith(
      expect.objectContaining({ messageThreadId: "42" }),
    );
  });

  // An external group drops such media before the journal; a family group journals and answers it.
  it.each(["video_note", "sticker", "video", "story", "game"])(
    "opens the window for a %s without a caption in a family group",
    async (kind) => {
      const repository = inGroup("all", "family_private");
      repository.followUps.answeredRecently.mockResolvedValue(true);
      const handler = createTelegramMessageHandler(repository);

      await handler(telegramContext().context, {
        ...groupMessage(""),
        raw: { date: 1_700_000_000, [kind]: { file_id: "file-1" } },
      });

      expect(repository.followUps.answeredRecently).toHaveBeenCalledTimes(1);
    },
  );

  it("reads a transcribed voice by its caption, so its words are never a command", async () => {
    const repository = inGroup("all", "family_private");
    repository.followUps.answeredRecently.mockResolvedValue(true);
    const handler = createTelegramMessageHandler(repository);

    await handler(telegramContext().context, {
      ...groupMessage("/start как это работает?"),
      raw: { date: 1_700_000_000, voice: { file_id: "voice-1" } },
    });

    expect(repository.followUps.answeredRecently).toHaveBeenCalledTimes(1);
  });

  it("tells the model what came when the message has no text", async () => {
    const repository = inGroup("all", "family_private");
    repository.followUps.answeredRecently.mockResolvedValue(true);
    repository.telegram.findIdentity.mockResolvedValue({
      familyId: "family-1",
      role: "member",
      userId: "member-1",
    });
    const handler = createTelegramMessageHandler(repository);

    await handler(telegramContext().context, {
      ...groupMessage(""),
      raw: { date: 1_700_000_000, sticker: { emoji: "😂", file_id: "s" } },
    });

    expect(repository.groupContext.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        followUpWithoutAddress: true,
        nonTextContent: { emoji: "😂", kind: "sticker" },
      }),
    );
  });

  it("marks a series as addressed when an earlier message of it called Mia", async () => {
    const repository = inGroup("all");
    // The window would be open: the mark must come from the series, not from this text.
    repository.followUps.answeredRecently.mockResolvedValue(true);
    const handler = createTelegramMessageHandler(repository);
    const last = groupMessage("какие заводы стоят?");

    await handler(telegramContext().context, {
      ...last,
      raw: {
        ...last.raw,
        [TELEGRAM_SERIES_MARKER_KEY]: {
          addressed: true,
          earlierUpdateIds: [],
          role: "current",
          telegramMessageIds: ["41"],
        },
      },
    });

    expect(repository.followUps.markTurn).toHaveBeenCalledExactlyOnceWith({
      address: "addressed",
      entryId: JOURNAL_ENTRY_ID,
    });
  });

  it("keeps the addressed-only mode as it was", async () => {
    const repository = inGroup("addressed_only");
    repository.followUps.answeredRecently.mockResolvedValue(true);
    const handler = createTelegramMessageHandler(repository);

    const result = await handler(telegramContext().context, groupMessage("а без яиц можно?"));

    expect(result).toBeNull();
    expect(repository.followUps.answeredRecently).not.toHaveBeenCalled();
  });

  it("does not mark an addressed message as a follow-up", async () => {
    const repository = inGroup("all");
    const handler = createTelegramMessageHandler(repository);

    await handler(telegramContext().context, groupMessage(`@${BOT_USERNAME} а без яиц можно?`));

    expect(repository.followUps.answeredRecently).not.toHaveBeenCalled();
    expect(repository.groupContext.prepare).toHaveBeenCalledWith(
      expect.not.objectContaining({ followUpWithoutAddress: true }),
    );
    expect(repository.followUps.markTurn).toHaveBeenCalledExactlyOnceWith({
      address: "addressed",
      entryId: JOURNAL_ENTRY_ID,
    });
  });
});
