/**
 * The follow-up window of a group whose mode continues a conversation (mode `all`, plan
 * 2026-12-08-product-fixes).
 *
 * Exports:
 * - `TELEGRAM_FOLLOW_UP_WINDOW_MINUTES`: how long after Mia's answer its person may go on without
 *   addressing her.
 * - `mayFollowUp`: whether a message has the shape of a follow-up at all.
 * - `TelegramFollowUpWindowRepository`, `telegramFollowUpWindowRepository`: whether Mia answered
 *   this person in this group and topic within the window before this message and the limit of
 *   answers in a row is not reached; the mark of how a message started its turn.
 * - `TELEGRAM_FOLLOW_UP_MAX_ANSWERS_IN_A_ROW`, `TelegramTurnAddress`: that limit and that mark.
 * - `createVoiceFollowUpCheck`: the same question at the ingress, before a voice is transcribed;
 *   Groq is still asked only after voice authorization (family groups only).
 *
 * Key constructs:
 * - The limit counts what the handler recorded when each turn started (`turn_address`, migration
 *   162), never what the journal text looks like: a series called her in an earlier message, a
 *   voice transcript names her, a secret hides the text. Only an addressed message resets it.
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
/**
 * Answered messages in a row that did not call her: after that many the window stays closed until
 * the person calls her (11 December 2026: a squabble of 18 such answers, each renewing the window).
 */
export const TELEGRAM_FOLLOW_UP_MAX_ANSWERS_IN_A_ROW = 3;
/** How a person's message started its turn: they called Mia, or only went on in the window. */
export type TelegramTurnAddress = "addressed" | "follow_up";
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
  /** Records on a journaled group message how it started its turn. */
  markTurn(input: { address: TelegramTurnAddress; entryId: string }): Promise<void>;
}

export const telegramFollowUpWindowRepository: TelegramFollowUpWindowRepository = {
  async markTurn(input) {
    await database().query("UPDATE telegram_group_messages SET turn_address = $2 WHERE id = $1", [
      input.entryId,
      input.address,
    ]);
  },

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
    if (result.rows[0]?.answered !== true) return false;
    // Answered follow-ups since the person's last address, read up to the limit. An answer of
    // several deliveries is one message, a silent turn is no answer and does not push one out.
    const run = await database().query<{ answered_follow_ups: number }>(
      `WITH last_address AS (
         SELECT coalesce(max(turn.sequence_id), 0) AS sequence_id
           FROM telegram_group_messages turn
          WHERE turn.group_id = $1
            AND turn.telegram_user_id = $4
            AND turn.turn_address = 'addressed'
            AND (turn.message_thread_id = $2::bigint
                 OR ($2::bigint IS NULL AND turn.message_thread_id IS NULL))
            AND ($3::bigint IS NULL OR turn.sequence_id < $3::bigint)
       )
       SELECT count(*)::int AS answered_follow_ups
         FROM (
           SELECT 1
             FROM telegram_group_messages turn, last_address
            WHERE turn.group_id = $1
              AND turn.telegram_user_id = $4
              AND turn.turn_address = 'follow_up'
              AND turn.sequence_id > last_address.sequence_id
              AND (turn.message_thread_id = $2::bigint
                   OR ($2::bigint IS NULL AND turn.message_thread_id IS NULL))
              AND ($3::bigint IS NULL OR turn.sequence_id < $3::bigint)
              AND EXISTS (
                SELECT 1 FROM telegram_group_messages answer
                 WHERE answer.reply_to_entry_id = turn.id AND answer.actor_kind = 'agent_self'
              )
            LIMIT $5
         ) answered`,
      [
        input.groupId,
        input.messageThreadId,
        input.beforeSequence,
        input.telegramUserId,
        TELEGRAM_FOLLOW_UP_MAX_ANSWERS_IN_A_ROW,
      ],
    );
    return (run.rows[0]?.answered_follow_ups ?? 0) < TELEGRAM_FOLLOW_UP_MAX_ANSWERS_IN_A_ROW;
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
