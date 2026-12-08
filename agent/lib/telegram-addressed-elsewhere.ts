/**
 * Whether a group message points at someone other than this bot (plan 2026-12-08-product-fixes).
 *
 * Exports:
 * - `addressesSomeoneElse`: a reply or a mention aimed at another person; such a message is that
 *   person's thread. The series of one author and the follow-up window of mode `all` ask the same
 *   question and read it here, so they never judge one message differently.
 *
 * Key constructs:
 * - A reply to someone else includes a reply quoting another chat (`external_reply`). In a forum
 *   topic Telegram makes every message a reply to the topic's root: that is no reply (as for
 *   `/whisper`).
 * - A mention of someone else is an `@username` or a person picked without one (`text_mention`).
 *   A forward's mentions are its author's words, not the sender's.
 */
import type { TelegramMessage } from "eve/channels/telegram";

import { telegramForumTopicId } from "./telegram-group-message-storage.js";
import {
  isReplyToBot,
  isTelegramForward,
  mentionsAnotherUsername,
} from "./telegram-message-policy.js";

function mentionsWithoutUsername(raw: Record<string, unknown>): boolean {
  return ["entities", "caption_entities"].some((key) => {
    const entities = raw[key];
    return (
      Array.isArray(entities) &&
      entities.some(
        (entity: unknown) =>
          typeof entity === "object" &&
          entity !== null &&
          "type" in entity &&
          entity.type === "text_mention",
      )
    );
  });
}

function repliesToSomeoneElse(message: TelegramMessage, botUsername: string): boolean {
  if (Object.hasOwn(message.raw, "external_reply")) return true;
  const target = message.replyToMessage;
  if (!target || isReplyToBot(message, botUsername)) return false;
  return target.messageId !== telegramForumTopicId(message);
}

/** `text` is what the message says: its text or caption (a voice: only its caption). */
export function addressesSomeoneElse(
  message: TelegramMessage,
  text: string,
  botUsername: string,
): boolean {
  if (repliesToSomeoneElse(message, botUsername)) return true;
  if (isTelegramForward(message.raw)) return false;
  return mentionsAnotherUsername(text, botUsername) || mentionsWithoutUsername(message.raw);
}
