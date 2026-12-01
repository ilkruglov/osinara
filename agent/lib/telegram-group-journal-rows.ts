/**
 * Rows of the group journal as the repository reads them.
 *
 * Exports:
 * - `TimelineRow`, `TIMELINE_COLUMNS`: the columns every timeline query selects over
 *   `telegram_group_messages` aliased `message`, the reply target's author included.
 * - `projectTimelineRow`: a row as a `TelegramGroupJournalEntry`, its text read as `journalText`.
 *
 * Split from `telegram-group-journal-repository.ts` (30 November 2026) to keep it under the module
 * size limit.
 */
import { journalText } from "./secret-redaction.js";
import type {
  TelegramGroupAttachmentSummary,
  TelegramGroupJournalEntry,
  TelegramTimelineSpeaker,
} from "./telegram-group-journal-context.js";
import type { TelegramTimelineActorKind } from "./telegram-inbound-actor.js";
import { REPLY_SPEAKER_SQL } from "./telegram-reply-speaker.js";

export interface TimelineRow {
  actor_id: string;
  actor_kind: TelegramTimelineActorKind;
  attachment_file_name: string | null;
  attachment_kind: "document" | "photo" | null;
  attachment_media_type: string | null;
  attachment_size: string | null;
  content_text: string | null;
  id: string;
  message_kind: string;
  message_thread_id: string | null;
  reply_to_message_id: string | null;
  reply_to_sequence_id: string | null;
  reply_to_speaker: TelegramTimelineSpeaker | null;
  sender_display_name: string | null;
  sender_is_bot: boolean;
  sender_tag: string | null;
  sender_username: string | null;
  sent_at: Date;
  sequence_id: string;
  telegram_message_id: string;
  telegram_sender_chat_id: string | null;
  telegram_user_id: string | null;
  omitted_before_sequence?: string | null;
}

export const TIMELINE_COLUMNS = `message.id, message.sequence_id::text, message.actor_kind,
  message.actor_id, message.telegram_message_id::text, message.message_thread_id::text,
  message.telegram_user_id, message.telegram_sender_chat_id,
  message.sender_username, message.sender_display_name, message.sender_tag,
  message.sender_is_bot, message.message_kind, message.content_text,
  message.reply_to_message_id::text, message.reply_to_sequence_id::text,
  message.sent_at, message.attachment_file_name, message.attachment_media_type,
  message.attachment_size::text, message.attachment_kind, ${REPLY_SPEAKER_SQL}`;

function attachment(row: TimelineRow): TelegramGroupAttachmentSummary | undefined {
  if (row.attachment_kind === null) return undefined;
  return {
    attachmentId: row.id,
    ...(row.attachment_file_name === null ? {} : { fileName: row.attachment_file_name }),
    kind: row.attachment_kind,
    ...(row.attachment_media_type === null ? {} : { mediaType: row.attachment_media_type }),
    ...(row.attachment_size === null ? {} : { size: Number(row.attachment_size) }),
  };
}

export function projectTimelineRow(row: TimelineRow): TelegramGroupJournalEntry {
  const summary = attachment(row);
  return {
    ...(summary === undefined ? {} : { attachment: summary }),
    actorId: row.actor_id,
    actorKind: row.actor_kind,
    // Rows stored before these rules are read by them.
    contentText: journalText(row.content_text),
    entryId: row.id,
    messageKind: row.message_kind,
    messageThreadId: row.message_thread_id,
    replyToMessageId: row.reply_to_message_id,
    replyToSequenceId: row.reply_to_sequence_id,
    replyToSpeaker: row.reply_to_speaker,
    senderDisplayName: row.sender_display_name,
    senderIsBot: row.sender_is_bot,
    senderTag: row.sender_tag,
    senderUsername: row.sender_username,
    sentAt: row.sent_at.toISOString(),
    sequenceId: row.sequence_id,
    telegramMessageId: row.telegram_message_id,
    telegramSenderChatId: row.telegram_sender_chat_id,
    telegramUserId: row.telegram_user_id,
  };
}
