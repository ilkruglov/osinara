/**
 * The follow-up window of a group whose mode continues a conversation (mode `all`, plan
 * 2026-12-08-product-fixes).
 *
 * Exports:
 * - `TELEGRAM_FOLLOW_UP_WINDOW_MINUTES`: how long after Mia's answer its person may go on without
 *   addressing her.
 * - `mayFollowUp`: whether a message has the shape of a follow-up at all.
 * - `TelegramFollowUpWindowRepository`, `telegramFollowUpWindowRepository`: whether Mia answered
 *   this person in this group and topic within the window before this message.
 * - `createVoiceFollowUpCheck`: the same question at the ingress, before a voice is transcribed;
 *   Groq is still asked only after voice authorization (family groups only).
 *
 * Key constructs:
 * - Only the person she answered (owner's decision): Mia's journaled answer replies to that
 *   person's message (`telegram-agent-timeline-repository.ts`), so the window reads the journal.
 *   A reaction is never journaled and opens no window.
 * - The clock is the message's own Telegram date against the time Mia's answer was delivered, and
 *   the order is the journal's: a message journaled before her answer never follows it up.
 * - A person only, never another bot: two bots following each other up would talk forever.
 * - A reply or a mention aimed at someone else is that person's thread and asks nothing of the
 *   model (`addressesSomeoneElse`, the same rule a series applies).
 * - Only a message with something to answer follows up: text, a caption, a photo, a file, a voice,
 *   or what `telegramNonTextContent` tells the model came (a sticker, a poll, a die…); not a
 *   command (a voice captioned with one would be transcribed and then dropped) or a service event.
 */
import type { TelegramMessage } from "eve/channels/telegram";

import { database } from "./database.js";
import { addressesSomeoneElse } from "./telegram-addressed-elsewhere.js";
import { telegramForumTopicId, telegramMessageSentAt } from "./telegram-group-message-storage.js";
import type { TelegramRepository } from "./telegram-repository.js";
import { isTelegramSlashCommand, telegramMessageText } from "./telegram-message-policy.js";
import { telegramNonTextContent } from "./telegram-non-text-content.js";

export const TELEGRAM_FOLLOW_UP_WINDOW_MINUTES = 5;
/** More journal rows than any group writes in the window: the search stays on the newest rows. */
const RECENT_ROWS = 300;

/** Content the model reads otherwise: the image, the file, the transcript. */
const SEEN_FIELDS = ["document", "photo", "voice"] as const;

/** Something to answer besides text: what the model sees, or what it is told came. */
function carriesContent(message: TelegramMessage): boolean {
  return (
    SEEN_FIELDS.some((field) => Object.hasOwn(message.raw, field)) ||
    telegramNonTextContent(message) !== null
  );
}

export function mayFollowUp(message: TelegramMessage, botUsername: string): boolean {
  if (!message.from || message.from.isBot || Object.hasOwn(message.raw, "sender_chat")) {
    return false;
  }
  // A voice is read by its caption, as the ingress reads it before transcription: the words of a
  // transcript are speech, never a command or a mention.
  const text = (
    Object.hasOwn(message.raw, "voice") ? message.caption : telegramMessageText(message)
  ).trim();
  if (!text && !carriesContent(message)) return false;
  if (isTelegramSlashCommand(text)) return false;
  return !addressesSomeoneElse(message, text, botUsername);
}

export interface TelegramFollowUpWindowRepository {
  answeredRecently(input: {
    /** The message's own Telegram date. */
    at: Date;
    /**
     * The message's journal sequence: Mia's answer must come before it. Null at the ingress, where
     * the message is not journaled yet: then only her answers delivered by its date count.
     */
    beforeSequence: string | null;
    groupId: string;
    messageThreadId: string | null;
    telegramUserId: string;
  }): Promise<boolean>;
}

export const telegramFollowUpWindowRepository: TelegramFollowUpWindowRepository = {
  async answeredRecently(input) {
    const result = await database().query<{ answered: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM (
           SELECT actor_kind, reply_to_entry_id, sent_at
           FROM telegram_group_messages
           WHERE group_id = $1
             -- As in the journal's own pages: IS NOT DISTINCT FROM keeps the general topic off the index.
             AND (message_thread_id = $2::bigint OR ($2::bigint IS NULL AND message_thread_id IS NULL))
             AND ($3::bigint IS NULL OR sequence_id < $3::bigint)
           ORDER BY sequence_id DESC
           LIMIT $6
         ) answer
         JOIN telegram_group_messages target ON target.id = answer.reply_to_entry_id
         WHERE answer.actor_kind = 'agent_self'
           AND target.telegram_user_id = $4
           AND answer.sent_at >= $5::timestamptz - make_interval(mins => $7)
           -- Telegram dates are whole seconds, a delivery time is not.
           AND answer.sent_at < $5::timestamptz + interval '1 second'
       ) AS answered`,
      [
        input.groupId,
        input.messageThreadId,
        input.beforeSequence,
        input.telegramUserId,
        input.at,
        RECENT_ROWS,
        TELEGRAM_FOLLOW_UP_WINDOW_MINUTES,
      ],
    );
    return result.rows[0]?.answered === true;
  },
};

export function createVoiceFollowUpCheck(dependencies: {
  botUsername: string;
  groups: Pick<TelegramRepository, "findGroup">;
  window: Pick<TelegramFollowUpWindowRepository, "answeredRecently">;
}): (message: TelegramMessage) => Promise<boolean> {
  return async (message) => {
    const chatType = message.chat.type;
    if (chatType !== "group" && chatType !== "supergroup") return false;
    if (!message.from || !mayFollowUp(message, dependencies.botUsername)) return false;
    // A failed check is no follow-up: the voice is journaled as before, never lost.
    try {
      const group = await dependencies.groups.findGroup(message.chat.id, chatType);
      if (group?.type !== "family_private" || group.messageMode !== "all") return false;
      return await dependencies.window.answeredRecently({
        at: telegramMessageSentAt(message),
        beforeSequence: null,
        groupId: group.groupId,
        messageThreadId: telegramForumTopicId(message),
        telegramUserId: message.from.id,
      });
    } catch (error) {
      console.error(
        JSON.stringify({
          code: "AGENT_TELEGRAM_FOLLOW_UP_CHECK_FAILED",
          error: error instanceof Error ? error.name : "UnknownError",
        }),
      );
      return false;
    }
  };
}
