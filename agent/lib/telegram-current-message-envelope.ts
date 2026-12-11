/**
 * The current message of a Telegram group or private turn, as the model reads it.
 *
 * Exports:
 * - `CurrentTelegramMessageEnvelopeInput`: what the envelope carries.
 * - `currentTelegramMessageEnvelope`: the exact `<current_telegram_message>` block.
 * - `composeTelegramTurnMessage`: joins a controlled timeline and the envelope, behind the handoff
 *   of a retired session when a new session opens.
 * - `currentTelegramMessageText`: reads the addressed message back out of the durable envelope.
 *
 * Key constructs:
 * - `followUpWithoutAddress`: the person did not address Mia but wrote soon after her answer to
 *   them in a group whose mode continues a conversation (`telegram-follow-up-window.ts`); what
 *   she does with such a turn is in `GROUP_ADDRESSING_RULES` (plans 2026-12-08-product-fixes and
 *   2026-12-11-window-silence-and-search).
 * - `nonTextContent`: what a message carries besides text (`telegram-non-text-content.ts`); Eve
 *   reads only text and captions, so a sticker or a poll was an empty message to the model.
 */
import { AppError } from "./app-error.js";
import type { TelegramNonTextContent } from "./telegram-non-text-content.js";
import type { TelegramReplyTargetSnapshot } from "./telegram-reply-target-snapshot.js";
import { escapeUntrustedContextJson } from "./untrusted-context-json.js";

const CURRENT_MESSAGE_OPEN_TAG = "<current_telegram_message>";
const CURRENT_MESSAGE_CLOSE_TAG = "</current_telegram_message>";
const TURN_MESSAGE_ERROR_CODE = "AGENT_TELEGRAM_TURN_MESSAGE_INVALID";

export interface CurrentTelegramMessageEnvelopeInput {
  currentSenderDisplayName: string;
  /** Member tag the group shows next to the sender of this message, if any. */
  currentSenderTag?: string | null;
  currentSenderUsername: string | null;
  currentSequence: string;
  /** The message continues a conversation with Mia without addressing her. */
  followUpWithoutAddress?: boolean;
  messageText: string;
  /** What came besides text (a sticker, a poll, a die…), which the model would not see otherwise. */
  nonTextContent?: TelegramNonTextContent | null;
  /** Untrusted fragment the author selected in the reply target, already bounded at ingress. */
  replyQuotedText?: string | null;
  replyTargetSnapshot?: TelegramReplyTargetSnapshot | null;
  replyTargetUnavailable: boolean;
  replyToSequenceId: string | null;
  /** Earlier messages of the same author answered by this turn (see `telegram-message-series.ts`). */
  seriesSequenceIds?: readonly string[];
}

function turnMessageError(reason: string, detail?: string): AppError {
  // The exact failure stays in logs; the caller only needs the stable contract error.
  console.error(
    JSON.stringify({
      code: TURN_MESSAGE_ERROR_CODE,
      reason,
      ...(detail === undefined ? {} : { detail }),
    }),
  );
  return new AppError(
    TURN_MESSAGE_ERROR_CODE,
    "Не удалось прочитать текущее сообщение группы. Отправьте сообщение ещё раз",
  );
}

export function currentTelegramMessageEnvelope(input: CurrentTelegramMessageEnvelopeInput): string {
  const snapshotConflict =
    input.replyTargetSnapshot !== null &&
    input.replyTargetSnapshot !== undefined &&
    (!input.replyTargetUnavailable || input.replyToSequenceId !== null);
  if ((input.replyTargetUnavailable && input.replyToSequenceId !== null) || snapshotConflict) {
    throw turnMessageError("reply_metadata_conflict");
  }
  // The exact envelope is retained as trusted composition metadata without Telegram identifiers.
  const currentMessage = escapeUntrustedContextJson({
    sourceSequence: input.currentSequence,
    senderDisplayName: input.currentSenderDisplayName,
    ...(input.currentSenderTag ? { senderTag: input.currentSenderTag } : {}),
    senderUsername: input.currentSenderUsername,
    ...(input.replyTargetSnapshot
      ? { replyTargetSnapshot: input.replyTargetSnapshot }
      : input.replyTargetUnavailable
        ? { replyTargetUnavailable: true }
        : {}),
    ...(input.replyToSequenceId === null ? {} : { replyToSequenceId: input.replyToSequenceId }),
    // Kept apart from the snapshot: the selection matters whether or not the target is in the
    // timeline, and one field means one copy of it in front of the model.
    ...(input.replyQuotedText ? { replyQuotedText: input.replyQuotedText } : {}),
    ...(input.seriesSequenceIds && input.seriesSequenceIds.length > 0
      ? { earlierMessagesInSeries: [...input.seriesSequenceIds] }
      : {}),
    ...(input.followUpWithoutAddress ? { followUpWithoutAddress: true } : {}),
    ...(input.nonTextContent ? { nonTextContent: input.nonTextContent } : {}),
    text: input.messageText,
  });
  return `${CURRENT_MESSAGE_OPEN_TAG}\n${currentMessage}\n${CURRENT_MESSAGE_CLOSE_TAG}`;
}

export function composeTelegramTurnMessage(
  timeline: string | null,
  currentMessageEnvelope: string,
  handoffBlock: string | null = null,
): string {
  return [handoffBlock, timeline, currentMessageEnvelope]
    .filter((part): part is string => part !== null)
    .join("\n\n");
}

/**
 * Reads the addressed message text back out of an envelope this module produced. Participant text
 * inside the envelope has its markup escaped, so the delimiters are unambiguous and a malformed
 * payload means the durable turn input is corrupt rather than merely unusual.
 */
export function currentTelegramMessageText(durableMessage: string): string {
  const opening = durableMessage.lastIndexOf(CURRENT_MESSAGE_OPEN_TAG);
  const closing = durableMessage.lastIndexOf(CURRENT_MESSAGE_CLOSE_TAG);
  if (opening < 0 || closing <= opening) throw turnMessageError("envelope_missing");

  const payload = durableMessage.slice(opening + CURRENT_MESSAGE_OPEN_TAG.length, closing).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch (error) {
    throw turnMessageError(
      "envelope_unparsable",
      error instanceof Error ? error.message : String(error),
    );
  }

  const text =
    typeof parsed === "object" && parsed !== null && "text" in parsed ? parsed.text : undefined;
  if (typeof text !== "string") throw turnMessageError("text_missing");
  return text;
}
