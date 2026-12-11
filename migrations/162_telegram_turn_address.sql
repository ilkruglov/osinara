-- How a person's group message started a turn (plan 2026-12-11-window-silence-and-search, 11 December
-- 2026): `addressed` when they called Mia, `follow_up` when the message only continued a conversation
-- in the follow-up window of mode `all`. The handler knows this when the turn starts, and the journal
-- text cannot tell it afterwards (a series called her in an earlier message, a voice transcript names
-- her, a secret hides the text). The window counts answered `follow_up` messages since the person's
-- last `addressed` one and stays closed after three in a row. Rows written before this migration
-- carry no mark and count as nothing.
ALTER TABLE telegram_group_messages
  ADD COLUMN turn_address text CHECK (turn_address IN ('addressed', 'follow_up'));

-- Only messages that started a turn are indexed: the count reads a person's newest marks in a group.
CREATE INDEX telegram_group_messages_turn_address
  ON telegram_group_messages (group_id, telegram_user_id, sequence_id DESC)
  WHERE turn_address IS NOT NULL;
