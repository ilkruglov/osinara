/**
 * The memory review prompt's view of journal entries.
 *
 * Constructs covered:
 * - A reply names its target's author and kind in the batch and in the preceding context, so the
 *   review does not attribute a fact to the wrong person when the target is outside both
 *   (30 November 2026).
 */
import { describe, expect, it } from "vitest";

import type { TelegramGroupJournalEntry } from "../telegram-group-journal-context.js";
import {
  formatMemoryReviewBatchPrompt,
  formatPrecedingContextForReview,
} from "./memory-review-prompt.js";

const reply: TelegramGroupJournalEntry = {
  actorId: "bot-1",
  actorKind: "telegram_bot",
  contentText: "Зависит от задачи",
  messageKind: "text",
  messageThreadId: null,
  replyToSequenceId: "68137",
  replyToSpeaker: { actorKind: "user", senderDisplayName: "Боря", senderUsername: "borya_k" },
  senderDisplayName: "Помощница",
  senderUsername: "helper_bot",
  sentAt: "2026-11-27T10:56:58.000Z",
  sequenceId: "68139",
};

describe("memory review prompt entries", () => {
  it("names who a reply answers in the batch and in the preceding context", () => {
    for (const text of [
      formatMemoryReviewBatchPrompt([reply]),
      formatPrecedingContextForReview([reply]),
    ]) {
      expect(text).toContain('"replyToActor":"user"');
      expect(text).toContain('"replyToName":"Боря (borya_k)"');
    }
  });

  // A channel post is not Mia's message: "assistant" made a reply to a channel read as a reply to her.
  it("keeps a channel post apart from Mia, as author and as reply target", () => {
    const post: TelegramGroupJournalEntry = {
      ...reply,
      actorKind: "telegram_channel",
      replyToSequenceId: null,
      replyToSpeaker: null,
      senderDisplayName: "Новости района",
      sequenceId: "100",
    };
    const answer: TelegramGroupJournalEntry = {
      ...reply,
      actorKind: "user",
      replyToSequenceId: "100",
      replyToSpeaker: {
        actorKind: "telegram_channel",
        senderDisplayName: "Новости района",
        senderUsername: "news",
      },
      sequenceId: "101",
    };
    const text = formatPrecedingContextForReview([post, answer]);
    expect(text).not.toContain("assistant");
    expect(text).toContain('"actor":"channel"');
    expect(text).toContain('"replyToActor":"channel"');
  });

  it("leaves an entry that answers nobody without the fields", () => {
    const text = formatMemoryReviewBatchPrompt([
      { ...reply, replyToSequenceId: null, replyToSpeaker: null },
    ]);
    expect(text).not.toContain("replyToName");
  });
});
