-- A group Mia was added to before it was registered (plan 2026-12-08-product-fixes, 8 December
-- 2026). When the person who added her is a family member, the family owner hears of it once, in a
-- private message with the group's name, and `manage_telegram_group status` lists the group with its
-- chat id so the model never guesses it. A stranger's group leaves no row. Mia leaving the group
-- deletes the row, so adding her again is told again.
CREATE TABLE telegram_group_join_notices (
  telegram_chat_id text PRIMARY KEY CHECK (telegram_chat_id ~ '^-[1-9][0-9]*$'),
  family_id uuid NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (btrim(title) <> ''),
  added_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  joined_at timestamptz NOT NULL,
  -- Set before the message is sent: a crash after it loses that one notice rather than repeating it.
  notified_at timestamptz
);

CREATE INDEX telegram_group_join_notices_unsent
  ON telegram_group_join_notices (joined_at)
  WHERE notified_at IS NULL;

CREATE INDEX telegram_group_join_notices_by_family
  ON telegram_group_join_notices (family_id);
