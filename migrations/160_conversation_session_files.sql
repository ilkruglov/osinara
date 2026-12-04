-- Documents the model reads in its own request are uploaded to DeepSeek's Files API and named by id
-- in the session history (plan 2026-12-03, part 2, 4 December 2026). DeepSeek answers 400 to a whole
-- request that names a file it no longer has, so a file must outlive every session that names it:
-- the session rotates before its oldest file is 29 days old (files live 30 days) and before it
-- would carry more than 20 (a request takes at most 20 documents). The files of a retired or deleted
-- session are deleted at DeepSeek by a schedule, again after a failure.
CREATE TABLE conversation_session_files (
  provider_file_id text PRIMARY KEY CHECK (provider_file_id <> ''),
  -- A deleted session leaves its files to the schedule, not to DeepSeek's expiry alone.
  conversation_session_id uuid REFERENCES conversation_sessions(id) ON DELETE SET NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  deleted_at timestamptz,
  delete_attempts integer NOT NULL DEFAULT 0 CHECK (delete_attempts >= 0),
  next_delete_attempt_at timestamptz,
  last_delete_error_code text
);

CREATE INDEX conversation_session_files_by_session
  ON conversation_session_files (conversation_session_id)
  WHERE deleted_at IS NULL;

CREATE INDEX conversation_session_files_pending_delete
  ON conversation_session_files (next_delete_attempt_at)
  WHERE deleted_at IS NULL;
