-- Every turn of a session counts its uploaded documents, deleted ones too (a deleted file still named
-- by the session's history makes DeepSeek refuse the request, so only rotation recovers). The index
-- of migration 160 covered live files only, and the count read the whole table of every session's
-- uploads (code review of 11 December 2026). One index over all rows replaces it: the queries that
-- ask for live files only read it as well.
DROP INDEX conversation_session_files_by_session;

CREATE INDEX conversation_session_files_by_session
  ON conversation_session_files (conversation_session_id);
