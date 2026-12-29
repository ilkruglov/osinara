/**
 * PostgreSQL durable Telegram ingress repository.
 *
 * Exports:
 * - `telegramIngressRepository`: production PostgreSQL implementation.
 */
import type { PoolClient, QueryResult } from "pg";

import { TELEGRAM_GROUP_TRUST_LOCK_HASH_SEED } from "../config.js";
import { AppError } from "./app-error.js";
import { parseExternalGroupToolAllowlist } from "./tool-policy/group-tool-catalog.js";
import { database } from "./database.js";
import {
  type ClaimRow,
  mapTelegramIngressClaim,
  requireFailure,
  requireLeaseMilliseconds,
  requireNonEmpty,
  requireUpdateId,
  requireUuid,
  type TelegramIngressRepository,
  validateEnqueueInput,
  NO_PRIVATE_BURST,
  type TelegramPrivateBurstPolicy,
} from "./telegram-ingress-contract.js";
import { telegramIngressProcessingRepository } from "./telegram-ingress-processing-repository.js";
import { carriesRefusedMediaNote } from "./telegram-refused-media.js";
import { withoutRichMediaBlocks } from "./telegram-rich-message.js";
import { telegramIngressSessionCursorRepository } from "./telegram-ingress-session-cursor-repository.js";
import { TURN_START_LOCK_SQL, TURN_START_PAUSED_SQL } from "./deploy/turn-start-pause.js";

const IGNORED_MEDIA_REASON = "external_media";
/** The file stayed out, its words and a note of it are queued. */
const DESCRIBED_MEDIA_REASON = "external_media_described";

async function insertIgnoredMedia(
  client: PoolClient,
  updateId: string,
  reason: string,
): Promise<void> {
  await client.query(
    `INSERT INTO telegram_ingress_ignored_updates (update_id, reason)
     VALUES ($1, $2)
     ON CONFLICT (update_id) DO NOTHING`,
    [updateId, reason],
  );
}

/** What an earlier delivery of this update was refused as, or null. */
async function refusedBefore(
  client: PoolClient,
  updateId: string,
): Promise<"described" | "dropped" | null> {
  const ignored = await client.query<{ reason: string }>(
    "SELECT reason FROM telegram_ingress_ignored_updates WHERE update_id = $1",
    [updateId],
  );
  const row = ignored.rows[0];
  if (!row) return null;
  return row.reason === DESCRIBED_MEDIA_REASON ? "described" : "dropped";
}

async function rollbackAndRethrow(client: PoolClient, error: unknown): Promise<never> {
  await client.query("ROLLBACK");
  throw error;
}

async function requireActiveLease(
  updateId: string,
  leaseToken: string,
  operation: () => Promise<number>,
): Promise<void> {
  requireUpdateId(updateId);
  requireNonEmpty(
    leaseToken,
    "AGENT_TELEGRAM_LEASE_INVALID",
    "Не задан токен аренды обработки Telegram",
  );
  requireUuid(
    leaseToken,
    "AGENT_TELEGRAM_LEASE_INVALID",
    "Токен аренды обработки Telegram имеет некорректный формат",
  );
  if ((await operation()) === 0) {
    throw new AppError(
      "AGENT_TELEGRAM_LEASE_LOST",
      "Срок обработки сообщения Telegram истёк. Операция остановлена для безопасного повторного запуска",
    );
  }
}

function requirePrivateBurstPolicy(burst: TelegramPrivateBurstPolicy): void {
  const { maxWaitMilliseconds, quietMilliseconds } = burst;
  if (
    ![maxWaitMilliseconds, quietMilliseconds].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ) ||
    maxWaitMilliseconds < quietMilliseconds
  ) {
    throw new AppError(
      "AGENT_TELEGRAM_BURST_WINDOW_INVALID",
      "Пауза перед ответом в личном чате задана неверно",
    );
  }
}

export const telegramIngressRepository: TelegramIngressRepository = {
  ...telegramIngressProcessingRepository,
  ...telegramIngressSessionCursorRepository,

  async acceptMedia(input) {
    requireUpdateId(input.updateId);
    requireNonEmpty(
      input.chatId,
      "AGENT_TELEGRAM_CHAT_ID_INVALID",
      "Telegram не передал идентификатор чата для проверки медиа",
    );
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [input.updateId]);
      // A refusal stands for every later delivery of the update, whatever the group may read now.
      const refused = await refusedBefore(client, input.updateId);
      if (refused) {
        await client.query("COMMIT");
        return refused;
      }
      const queued = await client.query(
        "SELECT 1 FROM telegram_ingress_updates WHERE update_id = $1",
        [input.updateId],
      );
      if (queued.rowCount) {
        await client.query("COMMIT");
        return "accepted";
      }
      if (input.chatType === "private") {
        await client.query("COMMIT");
        return "accepted";
      }
      if (input.chatType === "channel") {
        await insertIgnoredMedia(client, input.updateId, IGNORED_MEDIA_REASON);
        await client.query("COMMIT");
        return "dropped";
      }

      // Serialize absent rows and type changes with group administration before fixing the decision.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))", [
        input.chatId,
        TELEGRAM_GROUP_TRUST_LOCK_HASH_SEED,
      ]);
      const group = await client.query<{ tool_allowlist: string[]; type: string }>(
        `SELECT type::text, tool_allowlist
         FROM telegram_groups
         WHERE telegram_chat_id = $1
         FOR SHARE`,
        [input.chatId],
      );
      const policy = group.rows[0];
      const externalAllowlist = parseExternalGroupToolAllowlist(policy?.tool_allowlist);
      if (policy?.type === "family_private") {
        await client.query("COMMIT");
        return "accepted";
      }
      if (
        policy?.type === "external" &&
        input.mediaKind === "text_document_candidate" &&
        externalAllowlist?.has("import_telegram_attachment") === true
      ) {
        await client.query("COMMIT");
        return "accepted";
      }
      if (
        policy?.type === "external" &&
        (input.mediaKind === "native_photo" || input.mediaKind === "image_document_candidate") &&
        externalAllowlist?.has("inspect_workspace_image") === true
      ) {
        await client.query("COMMIT");
        return "accepted";
      }
      // PDF, Word and PowerPoint the model reads in its request (plan 2026-12-03, part 2).
      if (
        policy?.type === "external" &&
        input.mediaKind === "office_document_candidate" &&
        externalAllowlist?.has("read_documents") === true
      ) {
        await client.query("COMMIT");
        return "accepted";
      }
      // Only a connected external group keeps the words of a message whose file it may not read.
      // The decision is written before the note is queued: a crash or a second delivery between the
      // two must not let the file in once the group gets the right.
      const described = policy?.type === "external" && input.describable === true;
      await insertIgnoredMedia(
        client,
        input.updateId,
        described ? DESCRIBED_MEDIA_REASON : IGNORED_MEDIA_REASON,
      );
      await client.query("COMMIT");
      return described ? "described" : "dropped";
    } catch (error) {
      return rollbackAndRethrow(client, error);
    } finally {
      client.release();
    }
  },

  async enqueue(input) {
    validateEnqueueInput(input);
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      // One update-id lock serializes accepted payloads with payload-free ignored tombstones.
      await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [input.updateId]);
      // Of a refused update only its note is queued, never the update with the file.
      const refused = await refusedBefore(client, input.updateId);
      if (refused && !(refused === "described" && carriesRefusedMediaNote(input.payload))) {
        await client.query("COMMIT");
        return "duplicate";
      }

      // Serialize first use of one continuation without blocking unrelated Telegram conversations.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        input.continuationKey,
      ]);
      const alias = await client.query<{ queue_id: string }>(
        "SELECT queue_id FROM telegram_ingress_continuation_aliases WHERE continuation_key = $1",
        [input.continuationKey],
      );
      let queueId = alias.rows[0]?.queue_id;
      if (!queueId) {
        const queue = await client.query<{ id: string }>(
          "INSERT INTO telegram_ingress_queues (current_continuation_key) VALUES ($1) RETURNING id",
          [input.continuationKey],
        );
        queueId = queue.rows[0]!.id;
        await client.query(
          "INSERT INTO telegram_ingress_continuation_aliases (continuation_key, queue_id) VALUES ($1, $2)",
          [input.continuationKey, queueId],
        );
      }

      // Telegram retries are accepted only when every persisted input byte and routing field agrees.
      const inserted = await client.query(
        `INSERT INTO telegram_ingress_updates
           (update_id, queue_id, ingress_continuation_key, payload,
            voice_file_id, voice_file_size, voice_mime_type)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
         ON CONFLICT (update_id) DO NOTHING
         RETURNING update_id`,
        [
          input.updateId,
          queueId,
          input.continuationKey,
          JSON.stringify(input.payload),
          input.voice?.fileId ?? null,
          input.voice?.fileSize ?? null,
          input.voice?.mimeType ?? null,
        ],
      );
      if (inserted.rowCount === 1) {
        await client.query("COMMIT");
        return "inserted";
      }
      const existing = await client.query<{ identical: boolean }>(
        `SELECT queue_id = $2
             AND ingress_continuation_key = $3
             AND (payload = $4::jsonb OR payload = $8::jsonb)
             AND voice_file_id IS NOT DISTINCT FROM $5
             AND voice_file_size IS NOT DISTINCT FROM $6::bigint
             AND voice_mime_type IS NOT DISTINCT FROM $7 AS identical
         FROM telegram_ingress_updates
         WHERE update_id = $1`,
        [
          input.updateId,
          queueId,
          input.continuationKey,
          JSON.stringify(input.payload),
          input.voice?.fileId ?? null,
          input.voice?.fileSize ?? null,
          input.voice?.mimeType ?? null,
          // Telegram redelivers a rich post whose file was refused with the file still inside;
          // the stored text-only shape of the same update is the same update, not a conflict.
          JSON.stringify(withoutRichMediaBlocks(input.payload)),
        ],
      );
      if (existing.rows[0]?.identical !== true) {
        throw new AppError(
          "AGENT_TELEGRAM_UPDATE_CONFLICT",
          "Telegram повторно прислал идентификатор обновления с другими данными. Обработка остановлена",
        );
      }
      await client.query("COMMIT");
      return "duplicate";
    } catch (error) {
      return rollbackAndRethrow(client, error);
    } finally {
      client.release();
    }
  },

  async claimNext(leaseMilliseconds, burst = NO_PRIVATE_BURST) {
    requireLeaseMilliseconds(leaseMilliseconds);
    requirePrivateBurstPolicy(burst);
    // The anti-join makes every non-terminal earlier update a hard FIFO barrier for its queue.
    // A private chat still receiving a burst is left alone until it has been quiet for the window,
    // or the cap has passed since its head arrived; only a pending message waits, never a retry.
    // A group waits the same way only while an album of its queue is arriving (its photos are
    // separate updates a moment apart), so the series takes the whole album (25 November 2026).
    // A button press has no message and must compare as neither, never as unknown.
    const client = await database().connect();
    let result: QueryResult<ClaimRow>;
    try {
      await client.query("BEGIN");
      // Before the pause is read: a deploy setting it waits for this claim (turn-start-pause.ts).
      await client.query(TURN_START_LOCK_SQL);
      result = await client.query<ClaimRow>(
        `WITH candidate AS (
         SELECT item.update_id
         FROM telegram_ingress_updates item
         WHERE (item.status = 'pending'
             OR (item.status = 'processing' AND item.lease_expires_at <= now()))
           -- A deploy waiting for the running turns: updates stay queued until it is over.
           AND NOT ${TURN_START_PAUSED_SQL}
           AND NOT EXISTS (
             SELECT 1
             FROM telegram_ingress_updates earlier
             WHERE earlier.queue_id = item.queue_id
               AND earlier.update_id < item.update_id
                AND earlier.status IN ('pending', 'processing')
           )
           AND NOT (item.status = 'pending' AND $2::bigint > 0
             AND item.received_at > now() - ($3 * interval '1 millisecond')
             AND (
               ((item.payload #>> '{message,chat,type}') IS NOT DISTINCT FROM 'private'
                 AND EXISTS (
                   SELECT 1 FROM telegram_ingress_updates latest
                    WHERE latest.queue_id = item.queue_id AND latest.status = 'pending' AND latest.payload ? 'message'
                      AND latest.received_at > now() - ($2 * interval '1 millisecond')))
               -- Only an album of the head's own author: another author's album never joins its series.
               -- Not correlated with the row, so it runs once per claim, not once per waiting row.
               OR (COALESCE((item.payload #>> '{message,chat,type}') IN ('group', 'supergroup'), false)
                 AND (item.queue_id, COALESCE(item.payload #>> '{message,from,id}', '')) IN (
                   SELECT album.queue_id, COALESCE(album.payload #>> '{message,from,id}', '')
                     FROM telegram_ingress_updates album
                    WHERE album.status = 'pending'
                      AND album.payload #> '{message,media_group_id}' IS NOT NULL
                      AND album.received_at > now() - ($2 * interval '1 millisecond')))
             ))
         ORDER BY item.update_id
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE telegram_ingress_updates item
       SET status = 'processing',
           attempt_count = attempt_count + 1,
           lease_token = gen_random_uuid(),
           lease_expires_at = now() + ($1 * interval '1 millisecond'),
           last_error_code = NULL,
           last_error_message = NULL,
           updated_at = now()
       FROM candidate, telegram_ingress_queues queue
       WHERE item.update_id = candidate.update_id
         AND queue.id = item.queue_id
       RETURNING item.update_id::text, item.queue_id, item.ingress_continuation_key,
         item.payload, item.attempt_count, item.lease_token::text, item.lease_expires_at,
         item.voice_file_id, item.voice_file_size::text, item.voice_mime_type,
         item.voice_transcript, item.series_addressed, queue.current_continuation_key`,
        [leaseMilliseconds, burst.quietMilliseconds, burst.maxWaitMilliseconds],
      );
      await client.query("COMMIT");
    } catch (error) {
      return rollbackAndRethrow(client, error);
    } finally {
      client.release();
    }
    return result.rows[0] ? mapTelegramIngressClaim(result.rows[0]) : null;
  },

  async markSeriesAddressed(updateIds) {
    for (const updateId of updateIds) requireUpdateId(updateId);
    // Beside Telegram's update, not inside it: a redelivery must still compare equal.
    await database().query(
      `UPDATE telegram_ingress_updates SET series_addressed = true
        WHERE update_id = ANY($1::bigint[])`,
      [updateIds],
    );
  },

  async heldChatReadyIn(burst) {
    requirePrivateBurstPolicy(burst);
    if (burst.quietMilliseconds === 0) return null;
    // The same moment the claim condition waits for: quiet since the newest private message or
    // photo of the head author's album, or the cap counted from the head (the lowest update of
    // the queue, whatever order the updates arrived in). A group with no album arriving is not held.
    const result = await database().query<{ wait: string | null }>(
      `WITH pending AS (
         SELECT held.queue_id, held.received_at,
                held.payload #> '{message,media_group_id}' IS NOT NULL AS in_album,
                held.payload #>> '{message,from,id}' AS author,
                first_value(held.received_at) OVER queue AS head_received_at,
                first_value(held.payload #>> '{message,chat,type}') OVER queue AS head_chat_type,
                first_value(held.payload #>> '{message,from,id}') OVER queue AS head_author
           FROM telegram_ingress_updates held
          WHERE held.status = 'pending'
            AND (held.payload #>> '{message,chat,type}') IN ('private', 'group', 'supergroup')
            -- A chat whose head is already being worked on is not held: its tail waits for that turn.
            AND NOT EXISTS (
              SELECT 1 FROM telegram_ingress_updates busy
               WHERE busy.queue_id = held.queue_id AND busy.status = 'processing')
         WINDOW queue AS (PARTITION BY held.queue_id ORDER BY held.update_id)
       ), held AS (
         SELECT max(received_at) FILTER (
                  WHERE head_chat_type = 'private'
                     OR (in_album AND author IS NOT DISTINCT FROM head_author))
                  + ($1 * interval '1 millisecond') AS quiet_at,
                min(head_received_at) + ($2 * interval '1 millisecond') AS cap_at
           FROM pending
          GROUP BY queue_id
       )
       SELECT ceil(extract(epoch FROM min(LEAST(quiet_at, cap_at)) - clock_timestamp()) * 1000)::bigint::text AS wait
         FROM held
        WHERE quiet_at IS NOT NULL AND LEAST(quiet_at, cap_at) > clock_timestamp()`,
      [burst.quietMilliseconds, burst.maxWaitMilliseconds],
    );
    const wait = result.rows[0]?.wait;
    return wait === null || wait === undefined ? null : Math.max(0, Number(wait));
  },

  async claimFollowing(input) {
    requireLeaseMilliseconds(input.leaseMilliseconds);
    requireUpdateId(input.afterUpdateId);
    if (!Number.isSafeInteger(input.limit) || input.limit <= 0) return [];
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      // The head of this queue is leased by the caller. A later item is pending, or `processing`
      // with an expired lease when a restart cut its series (`releaseStaleLeases`): both may join,
      // in update order (sorted as numbers: the text of 100 sorts before 99). A live lease of
      // another drain and an album still arriving (its own series, once quiet) end the run; the
      // row locks keep a concurrent drain from interleaving a claim into it.
      const candidates = await client.query<{
        album_arriving: boolean;
        live_lease: boolean;
        payload: Record<string, unknown>;
        update_id: string;
        voice_file_id: string | null;
      }>(
        `SELECT update_id::text, payload, voice_file_id,
                (status = 'processing' AND lease_expires_at > now()) AS live_lease,
                (payload #> '{message,media_group_id}' IS NOT NULL
                  AND received_at > now() - ($4 * interval '1 millisecond')) AS album_arriving
         FROM telegram_ingress_updates
         WHERE queue_id = $1 AND update_id > $2::bigint AND status IN ('pending', 'processing')
         ORDER BY telegram_ingress_updates.update_id
         LIMIT $3
         FOR UPDATE`,
        [input.queueId, input.afterUpdateId, input.limit, input.albumQuietMilliseconds],
      );
      const accepted: string[] = [];
      for (const candidate of candidates.rows) {
        if (candidate.live_lease || candidate.album_arriving || candidate.voice_file_id !== null)
          break;
        if (!input.accept(candidate.payload)) break;
        accepted.push(candidate.update_id);
      }
      if (accepted.length === 0) {
        await client.query("COMMIT");
        return [];
      }
      const claimed = await client.query<ClaimRow>(
        `WITH claimed AS (
           UPDATE telegram_ingress_updates item
           SET status = 'processing',
               attempt_count = attempt_count + 1,
               lease_token = gen_random_uuid(),
               lease_expires_at = now() + ($2 * interval '1 millisecond'),
               last_error_code = NULL,
               last_error_message = NULL,
               updated_at = now()
           WHERE item.update_id = ANY($1::bigint[])
             AND (item.status = 'pending'
               OR (item.status = 'processing' AND item.lease_expires_at <= now()))
           RETURNING item.*
         )
         SELECT claimed.update_id::text, claimed.queue_id, claimed.ingress_continuation_key,
           claimed.payload, claimed.attempt_count, claimed.lease_token::text,
           claimed.lease_expires_at, claimed.voice_file_id, claimed.voice_file_size::text,
           claimed.voice_mime_type, claimed.voice_transcript, claimed.series_addressed,
           queue.current_continuation_key
         FROM claimed
         JOIN telegram_ingress_queues queue ON queue.id = claimed.queue_id
         ORDER BY claimed.update_id`,
        [accepted, input.leaseMilliseconds],
      );
      if (claimed.rowCount !== accepted.length) {
        throw new AppError(
          "AGENT_TELEGRAM_SERIES_CLAIM_FAILED",
          "Не удалось захватить серию сообщений Telegram целиком",
        );
      }
      await client.query("COMMIT");
      return claimed.rows.map(mapTelegramIngressClaim);
    } catch (error) {
      return rollbackAndRethrow(client, error);
    } finally {
      client.release();
    }
  },

  /** Queue tail behind a leased head, oldest first: what the chat said after the current message. */
  async listPendingAfter(input) {
    requireUpdateId(input.afterUpdateId);
    if (!Number.isSafeInteger(input.limit) || input.limit <= 0) return [];
    const result = await database().query<{ payload: Record<string, unknown>; received_at: Date }>(
      `SELECT payload, received_at
         FROM telegram_ingress_updates
        WHERE queue_id = $1 AND update_id > $2::bigint AND status = 'pending'
        ORDER BY update_id
        LIMIT $3`,
      [input.queueId, input.afterUpdateId, input.limit],
    );
    return result.rows.map((row) => ({ payload: row.payload, receivedAt: row.received_at }));
  },

  async hasPendingApprovalsInChat(telegramChatId) {
    requireNonEmpty(
      telegramChatId,
      "AGENT_TELEGRAM_CHAT_INVALID",
      "Не задан идентификатор Telegram-чата",
    );
    const result = await database().query<{ pending: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM telegram_hitl_approvals
          WHERE telegram_chat_id = $1 AND consumed_at IS NULL AND timed_out_at IS NULL
       ) AS pending`,
      [telegramChatId],
    );
    return result.rows[0]?.pending === true;
  },

  async hasPendingApprovals(eveSessionId) {
    requireNonEmpty(
      eveSessionId,
      "AGENT_TELEGRAM_SESSION_INVALID",
      "Eve не вернул идентификатор сессии",
    );
    const result = await database().query<{ pending: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM telegram_hitl_approvals
          WHERE eve_session_id = $1 AND consumed_at IS NULL
       ) AS pending`,
      [eveSessionId],
    );
    return result.rows[0]?.pending === true;
  },

  async releaseStaleLeases() {
    // Status stays `processing`: claimNext reclaims through its expired-lease branch, the attempt
    // counter increments, and a redispatch is deduplicated downstream by the journal.
    const result = await database().query(
      `UPDATE telegram_ingress_updates
       SET lease_expires_at = now(), updated_at = now()
       WHERE status = 'processing' AND lease_expires_at > now()`,
    );
    return result.rowCount ?? 0;
  },

  async renewLease(updateId, leaseToken, leaseMilliseconds) {
    requireLeaseMilliseconds(leaseMilliseconds);
    let expiresAt: Date | undefined;
    await requireActiveLease(updateId, leaseToken, async () => {
      const result = await database().query<{ lease_expires_at: Date }>(
        `UPDATE telegram_ingress_updates
         SET lease_expires_at = now() + ($3 * interval '1 millisecond'), updated_at = now()
         WHERE update_id = $1 AND status = 'processing' AND lease_token = $2
           AND lease_expires_at > now()
         RETURNING lease_expires_at`,
        [updateId, leaseToken, leaseMilliseconds],
      );
      expiresAt = result.rows[0]?.lease_expires_at;
      return result.rowCount ?? 0;
    });
    return expiresAt!;
  },

  async complete(updateId, leaseToken) {
    await requireActiveLease(updateId, leaseToken, async () => {
      const result = await database().query(
        `UPDATE telegram_ingress_updates
         SET status = 'completed', completed_at = now(),
             lease_token = NULL, lease_expires_at = NULL, updated_at = now()
         WHERE update_id = $1 AND status = 'processing' AND lease_token = $2
           AND lease_expires_at > now()`,
        [updateId, leaseToken],
      );
      return result.rowCount ?? 0;
    });
  },

  async release(updateId, leaseToken, failure) {
    requireFailure(failure);
    await requireActiveLease(updateId, leaseToken, async () => {
      const result = await database().query(
        `UPDATE telegram_ingress_updates
         SET status = 'pending', lease_token = NULL, lease_expires_at = NULL,
             last_error_code = $3, last_error_message = $4, updated_at = now()
         WHERE update_id = $1 AND status = 'processing' AND lease_token = $2
           AND lease_expires_at > now()`,
        [updateId, leaseToken, failure.code, failure.message],
      );
      return result.rowCount ?? 0;
    });
  },

  async releaseUndelivered(updateId, leaseToken, failure) {
    requireFailure(failure);
    await requireActiveLease(updateId, leaseToken, async () => {
      const result = await database().query(
        `UPDATE telegram_ingress_updates
         SET status = 'pending', lease_token = NULL, lease_expires_at = NULL, dispatch_started_at = NULL,
             last_error_code = $3, last_error_message = $4, updated_at = now()
         WHERE update_id = $1 AND status = 'processing' AND lease_token = $2
           AND lease_expires_at > now()`,
        [updateId, leaseToken, failure.code, failure.message],
      );
      return result.rowCount ?? 0;
    });
  },

  async fail(updateId, leaseToken, failure) {
    requireFailure(failure);
    await requireActiveLease(updateId, leaseToken, async () => {
      const result = await database().query(
        `UPDATE telegram_ingress_updates
         SET status = 'failed', lease_token = NULL, lease_expires_at = NULL,
             last_error_code = $3, last_error_message = $4,
             completed_at = now(), updated_at = now()
         WHERE update_id = $1 AND status = 'processing' AND lease_token = $2
           AND lease_expires_at > now()`,
        [updateId, leaseToken, failure.code, failure.message],
      );
      return result.rowCount ?? 0;
    });
  },

  async rekeyQueue(input) {
    requireNonEmpty(
      input.previousContinuationKey,
      "AGENT_TELEGRAM_CONTINUATION_INVALID",
      "Не задан предыдущий ключ продолжения Telegram",
    );
    requireNonEmpty(
      input.nextContinuationKey,
      "AGENT_TELEGRAM_CONTINUATION_INVALID",
      "Не задан новый ключ продолжения Telegram",
    );
    requireUuid(
      input.queueId,
      "AGENT_TELEGRAM_QUEUE_ID_INVALID",
      "Идентификатор очереди Telegram имеет некорректный формат",
    );
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      const queue = await client.query<{ current_continuation_key: string }>(
        "SELECT current_continuation_key FROM telegram_ingress_queues WHERE id = $1 FOR UPDATE",
        [input.queueId],
      );
      const current = queue.rows[0]?.current_continuation_key;
      if (!current) {
        throw new AppError(
          "AGENT_TELEGRAM_QUEUE_NOT_FOUND",
          "Очередь Telegram для обновления продолжения не найдена",
        );
      }
      const previousAlias = await client.query<{ queue_id: string }>(
        "SELECT queue_id FROM telegram_ingress_continuation_aliases WHERE continuation_key = $1",
        [input.previousContinuationKey],
      );
      if (previousAlias.rows[0]?.queue_id !== input.queueId) {
        throw new AppError(
          "AGENT_TELEGRAM_CONTINUATION_CONFLICT",
          "Предыдущий ключ продолжения Telegram принадлежит другой очереди",
        );
      }
      if (current !== input.previousContinuationKey && current !== input.nextContinuationKey) {
        throw new AppError(
          "AGENT_TELEGRAM_CONTINUATION_STALE",
          "Сессия Telegram уже перешла на другой ключ продолжения. Обновите состояние очереди",
        );
      }

      // A new Telegram bot-message anchor becomes an alias of the original logical queue.
      const nextAlias = await client.query<{ queue_id: string }>(
        "SELECT queue_id FROM telegram_ingress_continuation_aliases WHERE continuation_key = $1",
        [input.nextContinuationKey],
      );
      if (nextAlias.rows[0] && nextAlias.rows[0].queue_id !== input.queueId) {
        throw new AppError(
          "AGENT_TELEGRAM_CONTINUATION_CONFLICT",
          "Новый ключ продолжения Telegram уже принадлежит другой очереди",
        );
      }
      if (!nextAlias.rows[0]) {
        await client.query(
          "INSERT INTO telegram_ingress_continuation_aliases (continuation_key, queue_id) VALUES ($1, $2)",
          [input.nextContinuationKey, input.queueId],
        );
      }
      await client.query(
        `UPDATE telegram_ingress_queues
         SET current_continuation_key = $2, updated_at = now()
         WHERE id = $1`,
        [input.queueId, input.nextContinuationKey],
      );
      await client.query("COMMIT");
    } catch (error) {
      return rollbackAndRethrow(client, error);
    } finally {
      client.release();
    }
  },
};
