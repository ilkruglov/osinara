/**
 * The author of the message a journal row answers, read together with the row.
 *
 * Exports:
 * - `REPLY_SPEAKER_EXPRESSION`, `REPLY_SPEAKER_SQL`: that author as JSON in the shape of
 *   `TelegramTimelineSpeaker`, or NULL (an expression, or the column `reply_to_speaker`) for a query
 *   over `telegram_group_messages` aliased `message`; one primary-key lookup per row, within the
 *   row's conversation and forum topic.
 * - `replySpeakerSqlAfter`: the same column limited to targets after a sequence (memory review).
 *
 * Key construct:
 * - The name comes from the journal, not from the selected timeline, so a line names the author it
 *   answers even when the target itself was left out of the timeline (27 November 2026).
 */

// Only a target of the same conversation and forum topic: a line must not name the author of a
// message its own timeline leaves out by topic (review, 30 November 2026).
function speakerExpression(extraCondition = ""): string {
  return `(SELECT json_build_object(
    'actorKind', target.actor_kind,
    'senderDisplayName', target.sender_display_name,
    'senderUsername', target.sender_username)
  FROM telegram_group_messages AS target
  WHERE target.id = message.reply_to_entry_id
    AND target.conversation_id = message.conversation_id
    AND target.message_thread_id IS NOT DISTINCT FROM message.message_thread_id${extraCondition})`;
}

export const REPLY_SPEAKER_EXPRESSION = speakerExpression();

export const REPLY_SPEAKER_SQL = `${REPLY_SPEAKER_EXPRESSION} AS reply_to_speaker`;

/**
 * The same column, but only for a target after `afterSequence` (an SQL expression): memory review
 * reads nothing from before it was last turned back on, the author of a reply's target included.
 */
export function replySpeakerSqlAfter(afterSequence: string): string {
  return `${speakerExpression(`\n    AND target.sequence_id > ${afterSequence}`)} AS reply_to_speaker`;
}
