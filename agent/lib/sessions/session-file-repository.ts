/**
 * Documents a session names at DeepSeek (plan 2026-12-03, part 2; migration 160).
 *
 * Exports:
 * - `sessionDocuments`: how many files a session still has at DeepSeek and when the oldest came,
 *   for its rotation (`session-policy.ts`).
 * - `sessionFileRepository`: records an uploaded file, lists files due for deletion at DeepSeek
 *   (of a retired or deleted session, or expired) and marks the outcome of a deletion.
 *
 * Key construct:
 * - A failed deletion waits 5 minutes, doubling each time up to a day; a file DeepSeek no longer
 *   has counts as deleted (the client answers so for 404).
 */
import type { PoolClient } from "pg";

import { database } from "../database.js";

// The delay doubles from 5 minutes up to a day; the exponent stops at 20 (far past a day) so the
// product stays within bigint however many times a deletion fails.
const FIRST_RETRY_MS = 5 * 60 * 1_000;
const LONGEST_RETRY_MS = 24 * 60 * 60 * 1_000;

export async function sessionDocuments(
  client: PoolClient,
  sessionId: string,
): Promise<{ count: number; oldestUploadedAt: Date | null }> {
  // Deleted files count too: the session's history still names them, and DeepSeek refuses a request
  // naming a gone one, so only rotation recovers (an expired file of a live session is deleted).
  const result = await client.query<{ count: string; oldest: Date | null }>(
    `SELECT count(*) AS count, min(uploaded_at) AS oldest
       FROM conversation_session_files
      WHERE conversation_session_id = $1`,
    [sessionId],
  );
  const row = result.rows[0];
  return { count: Number(row?.count ?? 0), oldestUploadedAt: row?.oldest ?? null };
}

export const sessionFileRepository = {
  async record(input: {
    expiresAt: Date;
    fileId: string;
    sessionId: string;
    uploadedAt: Date;
  }): Promise<void> {
    await database().query(
      `INSERT INTO conversation_session_files
         (provider_file_id, conversation_session_id, uploaded_at, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [input.fileId, input.sessionId, input.uploadedAt, input.expiresAt],
    );
  },

  async dueForDeletion(now: Date, limit: number): Promise<string[]> {
    const result = await database().query<{ provider_file_id: string }>(
      `SELECT f.provider_file_id
         FROM conversation_session_files f
         LEFT JOIN conversation_sessions s ON s.id = f.conversation_session_id
        WHERE f.deleted_at IS NULL
          AND (f.next_delete_attempt_at IS NULL OR f.next_delete_attempt_at <= $1)
          AND (s.id IS NULL OR s.retired_at IS NOT NULL OR f.expires_at <= $1)
        ORDER BY f.uploaded_at
        LIMIT $2`,
      [now, limit],
    );
    return result.rows.map((row) => row.provider_file_id);
  },

  async markDeleted(fileId: string, now: Date): Promise<void> {
    await database().query(
      `UPDATE conversation_session_files
          SET deleted_at = $2, next_delete_attempt_at = NULL
        WHERE provider_file_id = $1`,
      [fileId, now],
    );
  },

  async markDeleteFailed(fileId: string, code: string, now: Date): Promise<void> {
    await database().query(
      `UPDATE conversation_session_files
          SET delete_attempts = delete_attempts + 1,
              last_delete_error_code = $2,
              next_delete_attempt_at = $3::timestamptz
                + least($4::bigint * power(2, least(delete_attempts, 20))::bigint, $5::bigint)
                  * interval '1 millisecond'
        WHERE provider_file_id = $1`,
      [fileId, code, now, FIRST_RETRY_MS, LONGEST_RETRY_MS],
    );
  },
};
