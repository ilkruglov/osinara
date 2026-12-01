/**
 * PostgreSQL dispatch state for silent memory-review batches.
 *
 * Export:
 * - `memoryReviewDispatchRepository`: leasing and exact pre/post Eve handoff transitions.
 */
import { AppError } from "../app-error.js";
import { database } from "../database.js";
import type { PoolClient } from "pg";
import type { TelegramGroupJournalEntry } from "../telegram-group-journal-context.js";
import {
  MEMORY_REVIEW_BATCH_SIZE,
  MEMORY_REVIEW_CONTEXT_LIMIT,
  MEMORY_REVIEW_SLOTS_PER_SUBJECT,
  MEMORY_REVIEW_SLOTS_TOTAL,
  MEMORY_REVIEW_EXTERNAL_IDLE_MILLISECONDS,
  MEMORY_REVIEW_EXTERNAL_IDLE_MIN_BATCH_SOURCES,
  MEMORY_REVIEW_EXTERNAL_IDLE_MIN_SOURCES,
  MEMORY_REVIEW_IDLE_MILLISECONDS,
  MEMORY_REVIEW_IDLE_MIN_BATCH_SOURCES,
  MEMORY_REVIEW_IDLE_MIN_SOURCES,
  MEMORY_REVIEW_LONG_IDLE_MILLISECONDS,
  MEMORY_REVIEW_MATERIALIZE_LANE_LIMIT,
  MEMORY_REVIEW_MAX_IN_FLIGHT,
  MEMORY_REVIEW_PRECEDING_CONTEXT_LIMIT,
} from "./memory-review-config.js";
import {
  memoryReviewDispatchTerminalRepository,
  terminalizeStaleMemoryReviewBatches,
} from "./memory-review-dispatch-terminal-repository.js";
import {
  formatExistingMemoryForReview,
  formatMemoryReviewBatchPrompt,
  formatPrecedingContextForReview,
  type ReviewMemoryContextItem,
  type ReviewSubjectSlots,
} from "./memory-review-prompt.js";
import type { MemoryReviewClaim } from "./memory-review-repository.js";
import { replySpeakerSqlAfter } from "../telegram-reply-speaker.js";
import { projectReviewSource as project, type ReviewSourceRow } from "./memory-review-source.js";
import { TURN_START_LOCK_SQL, TURN_START_PAUSED_SQL } from "../deploy/turn-start-pause.js";
import { MEMORY_REVIEW_CLAIM_LOCK } from "./memory-review-lane-restart.js";

interface SourceRow extends ReviewSourceRow {
  telegram_user_id: string | null;
}

interface LaneRow {
  conversation_id: string;
  /** `external` or `family_private` for a group lane, null for a personal conversation. */
  group_type: string | null;
  id: string;
  message_thread_id: string | null;
  processed_through_sequence: string;
}

/** The batch thresholds of a lane: external groups wait for more and longer. */
function laneThresholds(lane: Pick<LaneRow, "group_type">) {
  return lane.group_type === "external"
    ? {
        idleMilliseconds: MEMORY_REVIEW_EXTERNAL_IDLE_MILLISECONDS,
        idleMinBatchSources: MEMORY_REVIEW_EXTERNAL_IDLE_MIN_BATCH_SOURCES,
        idleMinSources: MEMORY_REVIEW_EXTERNAL_IDLE_MIN_SOURCES,
      }
    : {
        idleMilliseconds: MEMORY_REVIEW_IDLE_MILLISECONDS,
        idleMinBatchSources: MEMORY_REVIEW_IDLE_MIN_BATCH_SOURCES,
        idleMinSources: MEMORY_REVIEW_IDLE_MIN_SOURCES,
      };
}

interface PendingSourceRow {
  id: string;
  sent_at: Date;
  sequence_id: string;
}

async function insertBackgroundBatch(
  client: PoolClient,
  lane: LaneRow,
  sources: readonly PendingSourceRow[],
): Promise<void> {
  const first = sources[0]!;
  const last = sources.at(-1)!;
  const batch = await client.query<{ id: string }>(
    `INSERT INTO memory_review_batches
       (lane_id, conversation_id, batch_kind, status, predecessor_sequence,
        from_sequence, through_sequence, source_count)
     VALUES ($1, $2, 'background', 'pending', $3, $4, $5, $6) RETURNING id`,
    [
      lane.id,
      lane.conversation_id,
      lane.processed_through_sequence,
      first.sequence_id,
      last.sequence_id,
      sources.length,
    ],
  );
  await client.query(
    `INSERT INTO memory_review_batch_sources
       (batch_id, conversation_id, timeline_entry_id, timeline_sequence)
     SELECT $1, $2, source.id, source.sequence_id
       FROM unnest($3::uuid[], $4::bigint[]) AS source(id, sequence_id)`,
    [
      batch.rows[0]!.id,
      lane.conversation_id,
      sources.map((source) => source.id),
      sources.map((source) => source.sequence_id),
    ],
  );
}

async function pendingSources(client: PoolClient, lane: LaneRow): Promise<PendingSourceRow[]> {
  const result = await client.query<PendingSourceRow>(
    `SELECT message.id, message.sequence_id::text, message.sent_at
       FROM telegram_group_messages AS message
      WHERE message.conversation_id = $1 AND message.actor_kind IN ('user', 'telegram_bot')
        AND message.message_thread_id IS NOT DISTINCT FROM $2::bigint
        AND message.sequence_id > $3::bigint
      ORDER BY message.sequence_id LIMIT $4`,
    [
      lane.conversation_id,
      lane.message_thread_id,
      lane.processed_through_sequence,
      MEMORY_REVIEW_BATCH_SIZE,
    ],
  );
  return result.rows;
}

async function laneHasBatchAtCursor(client: PoolClient, lane: LaneRow): Promise<boolean> {
  const existing = await client.query(
    "SELECT 1 FROM memory_review_batches WHERE lane_id = $1 AND predecessor_sequence = $2",
    [lane.id, lane.processed_through_sequence],
  );
  return (existing.rowCount ?? 0) > 0;
}

// Lanes that may need a batch now, found in one statement and locked without waiting.
// Load run, 3 October 2026: locking every lane and querying each twice per minute made a turn wait
// 30-100 s for its own lane at 20 000 chats, and replicas queued behind each other. The caller still
// re-checks every locked lane with the exact batch rules; this only skips lanes that cannot qualify.
async function lockedDueLanes(
  client: PoolClient,
  now: Date,
  groupOnly: boolean,
  laneLimit: number,
): Promise<LaneRow[]> {
  const result = await client.query<LaneRow>(
    `WITH due AS (
       SELECT lane.id, telegram_group.type::text AS group_type
         FROM memory_review_lanes AS lane
         JOIN application_conversations AS conversation ON conversation.id = lane.conversation_id
         LEFT JOIN telegram_groups AS telegram_group ON telegram_group.id = conversation.telegram_group_id
         CROSS JOIN LATERAL (
           -- "Newest" is the last pending message by sequence, as the batch rules read it.
           SELECT count(*)::int AS pending,
                  (array_agg(waiting.sent_at ORDER BY waiting.sequence_id DESC))[1] AS newest_at
             FROM (SELECT message.sent_at, message.sequence_id FROM telegram_group_messages AS message
                    WHERE message.conversation_id = lane.conversation_id
                      AND message.actor_kind IN ('user', 'telegram_bot')
                      AND message.message_thread_id IS NOT DISTINCT FROM lane.message_thread_id
                      AND message.sequence_id > lane.processed_through_sequence
                    ORDER BY message.sequence_id LIMIT $2) AS waiting
         ) AS stats
        WHERE ($1::boolean = false OR conversation.telegram_group_id IS NOT NULL)
          AND COALESCE(telegram_group.memory_review_enabled, true)
          AND stats.pending > 0
          AND NOT EXISTS (
            SELECT 1 FROM memory_review_batches AS batch
             WHERE batch.lane_id = lane.id AND batch.predecessor_sequence = lane.processed_through_sequence
          )
          AND (stats.pending >= CASE WHEN telegram_group.type = 'external' THEN $8::int ELSE $3::int END
            OR (stats.pending >= CASE WHEN telegram_group.type = 'external' THEN $9::int ELSE $4::int END
                AND stats.newest_at <= $6::timestamptz - make_interval(
                  secs => CASE WHEN telegram_group.type = 'external' THEN $10::int ELSE $5::int END / 1000.0))
            OR stats.newest_at <= $6::timestamptz - make_interval(secs => $7 / 1000.0))
     )
     SELECT lane.id, lane.conversation_id, lane.message_thread_id::text,
            lane.processed_through_sequence::text, due.group_type
       FROM memory_review_lanes AS lane
       JOIN due ON due.id = lane.id
      ORDER BY lane.created_at, lane.id FOR UPDATE OF lane SKIP LOCKED LIMIT $11`,
    [
      groupOnly,
      MEMORY_REVIEW_BATCH_SIZE,
      groupOnly ? MEMORY_REVIEW_BATCH_SIZE : MEMORY_REVIEW_IDLE_MIN_SOURCES,
      MEMORY_REVIEW_IDLE_MIN_BATCH_SOURCES,
      MEMORY_REVIEW_IDLE_MILLISECONDS,
      now,
      MEMORY_REVIEW_LONG_IDLE_MILLISECONDS,
      groupOnly ? MEMORY_REVIEW_BATCH_SIZE : MEMORY_REVIEW_EXTERNAL_IDLE_MIN_SOURCES,
      MEMORY_REVIEW_EXTERNAL_IDLE_MIN_BATCH_SOURCES,
      MEMORY_REVIEW_EXTERNAL_IDLE_MILLISECONDS,
      laneLimit,
    ],
  );
  return result.rows;
}

async function loadReviewMemoryContext(
  client: PoolClient,
  input: {
    authorTelegramUserIds: readonly string[];
    familyId: string;
    scope: "family" | "group" | "personal";
    scopePartitionKey: string;
  },
): Promise<ReviewMemoryContextItem[]> {
  // Claims about the batch authors plus subject-less claims of the same partition.
  const result = await client.query<ReviewMemoryContextItem>(
    `SELECT ref.memory_ref AS "memoryRef", item.kind::text AS kind, item.attribute, item.content,
            COALESCE(participant.display_name_snapshot, item.subject_label) AS "subjectLabel"
       FROM memory_items AS item
       JOIN memory_item_refs AS ref ON ref.memory_item_id = item.id
       LEFT JOIN conversation_participants AS participant
         ON participant.id = item.subject_participant_id
      WHERE item.family_id = $1 AND item.scope = $2 AND item.scope_partition_key = $3
        AND item.claim_status = 'active' AND item.sensitivity = 'normal'
        AND (participant.telegram_user_id = ANY($4::text[]) OR item.subject_participant_id IS NULL)
      ORDER BY item.updated_at DESC LIMIT $5`,
    [
      input.familyId,
      input.scope,
      input.scopePartitionKey,
      input.authorTelegramUserIds,
      MEMORY_REVIEW_CONTEXT_LIMIT,
    ],
  );
  return result.rows;
}

async function loadReviewSubjectSlots(
  client: PoolClient,
  input: {
    authorTelegramUserIds: readonly string[];
    authorUsernames: readonly string[];
    familyId: string;
    scope: "family" | "group" | "personal";
    scopePartitionKey: string;
  },
): Promise<ReviewSubjectSlots[]> {
  // The slots of the batch authors only, the most recently touched first and at most
  // MEMORY_REVIEW_SLOTS_PER_SUBJECT per author: the records block is capped at forty and shows
  // only a few of them. Label-only subjects stay out: the largest group holds 1 553 slots, 748
  // of them on label subjects, some 50 000 characters (Codex review, 6 October 2026).
  // A record names its subject by conversation participant (group), by family user (family,
  // personal) or by a label the review wrote, «Имя (username)» for 2 575 of 3 095 group records
  // on production; the first two match the batch authors by Telegram id, the label by the
  // username in its parentheses. One subject is one key: the Telegram id, or for labels the
  // username, since one person's labels vary in spelling («Илья Круглов», «Ilya Kruglov»,
  // «Илья», all «(ilya_kruglov)»); the key keeps two namesakes apart and caps the slots per
  // person, not per spelling (Codex review, 6 October 2026).
  const result = await client.query<ReviewSubjectSlots>(
    `SELECT min("subjectLabel") AS "subjectLabel", array_agg(attribute ORDER BY touched_at DESC) AS attributes
       FROM (SELECT subject_key, min(label) AS "subjectLabel", attribute, max(updated_at) AS touched_at,
                    row_number() OVER (PARTITION BY subject_key ORDER BY max(updated_at) DESC) AS rank,
                    row_number() OVER (ORDER BY max(updated_at) DESC) AS overall_rank
               FROM (SELECT COALESCE(participant.telegram_user_id, family_user.telegram_user_id,
                                     '@' || (regexp_match(item.subject_label, '\\(([A-Za-z0-9_]+)\\)\\s*$'))[1]) AS subject_key,
                            COALESCE(participant.display_name_snapshot, family_user.display_name, item.subject_label) AS label,
                            item.attribute, item.updated_at
                       FROM memory_items AS item
                       LEFT JOIN conversation_participants AS participant ON participant.id = item.subject_participant_id
                       LEFT JOIN users AS family_user ON family_user.id = item.subject_user_id
                      WHERE item.family_id = $1 AND item.scope = $2 AND item.scope_partition_key = $3
                        AND item.claim_status = 'active' AND item.sensitivity = 'normal' AND item.attribute IS NOT NULL
                        AND (COALESCE(participant.telegram_user_id, family_user.telegram_user_id) = ANY($4::text[])
                             OR (item.subject_participant_id IS NULL AND item.subject_user_id IS NULL
                                 AND (regexp_match(item.subject_label, '\\(([A-Za-z0-9_]+)\\)\\s*$'))[1] = ANY($6::text[])))) AS record
              GROUP BY subject_key, attribute) AS slot
      WHERE rank <= $5 AND overall_rank <= $7
      GROUP BY subject_key ORDER BY 1`,
    [
      input.familyId,
      input.scope,
      input.scopePartitionKey,
      input.authorTelegramUserIds,
      MEMORY_REVIEW_SLOTS_PER_SUBJECT,
      input.authorUsernames,
      MEMORY_REVIEW_SLOTS_TOTAL,
    ],
  );
  return result.rows;
}

async function precedingContext(
  client: PoolClient,
  input: {
    /** The lane's `context_floor_sequence`: where review was last turned back on. */
    contextFloorSequence: string;
    conversationId: string;
    firstSequence: string;
    messageThreadId: string | null;
  },
): Promise<TelegramGroupJournalEntry[]> {
  // Both sides of the earlier conversation, newest first, then restored to timeline order.
  const result = await client.query<SourceRow>(
    `SELECT message.id, message.sequence_id::text, message.actor_kind, message.actor_id,
            message.message_thread_id::text, message.sender_username,
            message.sender_display_name, message.sender_tag, message.message_kind, message.content_text,
            message.reply_to_sequence_id::text, message.sent_at, message.telegram_user_id,
            ${replySpeakerSqlAfter("$5::bigint")}
       FROM telegram_group_messages AS message
      WHERE message.conversation_id = $1
        AND message.message_thread_id IS NOT DISTINCT FROM $2::bigint
        AND message.sequence_id < $3::bigint AND message.content_text IS NOT NULL
        -- Nothing from before review was last turned back on: that time was never reviewed.
        AND message.sequence_id > $5::bigint
      ORDER BY message.sequence_id DESC LIMIT $4`,
    [
      input.conversationId,
      input.messageThreadId,
      input.firstSequence,
      MEMORY_REVIEW_PRECEDING_CONTEXT_LIMIT,
      input.contextFloorSequence,
    ],
  );
  return result.rows.reverse().map(project);
}

async function materializeReadyBatches(
  client: PoolClient,
  now: Date,
  laneLimit: number,
): Promise<void> {
  // This is the crash-recovery path for a committed 50th message whose inline observer did not run.
  for (const lane of await lockedDueLanes(client, now, true, laneLimit)) {
    if (await laneHasBatchAtCursor(client, lane)) continue;
    const sources = await pendingSources(client, lane);
    if (sources.length < MEMORY_REVIEW_BATCH_SIZE) continue;
    await insertBackgroundBatch(client, lane, sources);
  }
}

async function materializeIdleBatches(
  client: PoolClient,
  now: Date,
  laneLimit: number,
): Promise<void> {
  // Personal conversations never had lanes; create them from sequence 0 so history is reviewed once.
  await client.query(
    `INSERT INTO memory_review_lanes (conversation_id, message_thread_id, processed_through_sequence)
     SELECT conversation.id, NULL, 0
       FROM application_conversations AS conversation
      WHERE conversation.scope = 'personal'
        AND NOT EXISTS (
          SELECT 1 FROM memory_review_lanes AS lane
           WHERE lane.conversation_id = conversation.id AND lane.message_thread_id IS NULL
        )
     ON CONFLICT (conversation_id, message_thread_id) DO NOTHING`,
  );
  for (const lane of await lockedDueLanes(client, now, false, laneLimit)) {
    if (await laneHasBatchAtCursor(client, lane)) continue;
    const sources = await pendingSources(client, lane);
    const newest = sources.at(-1);
    if (!newest) continue;
    const silence = now.getTime() - newest.sent_at.getTime();
    const thresholds = laneThresholds(lane);
    const full = sources.length >= thresholds.idleMinSources;
    const idle =
      silence >= thresholds.idleMilliseconds && sources.length >= thresholds.idleMinBatchSources;
    // A lone remark after a long silence still deserves one look; it just does not get its own call early.
    const longIdle = silence >= MEMORY_REVIEW_LONG_IDLE_MILLISECONDS;
    if (!full && !idle && !longIdle) continue;
    await insertBackgroundBatch(client, lane, sources);
  }
}

export const memoryReviewDispatchRepository = {
  ...memoryReviewDispatchTerminalRepository,
  async claimPending(input: {
    leaseMilliseconds: number;
    limit: number;
    /** Lanes materialized this pass; the rest qualify again next time. */
    materializeLaneLimit?: number;
    /** Background reviews allowed to run at once; a claim takes only what is left under it. */
    maxInFlight?: number;
    now: Date;
  }): Promise<MemoryReviewClaim[]> {
    const laneLimit = input.materializeLaneLimit ?? MEMORY_REVIEW_MATERIALIZE_LANE_LIMIT;
    const maxInFlight = input.maxInFlight ?? MEMORY_REVIEW_MAX_IN_FLIGHT;
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      // Before the pause is read: a deploy setting it waits for this claim (turn-start-pause.ts).
      await client.query(TURN_START_LOCK_SQL);
      // One claim pass at a time: two passes counting the in-flight cap at once each took what
      // looked free and doubled it (Codex review, 6 November 2026). A pass that finds another one
      // under way leaves this tick to it.
      const pass = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired",
        [MEMORY_REVIEW_CLAIM_LOCK],
      );
      if (pass.rows[0]?.acquired !== true) {
        await client.query("COMMIT");
        return [];
      }
      const discarded = await terminalizeStaleMemoryReviewBatches(client, input.now);
      await materializeReadyBatches(client, input.now, laneLimit);
      await materializeIdleBatches(client, input.now, laneLimit);
      const claimed = await client.query<{
        context_floor_sequence: string;
        conversation_chat_id: string;
        conversation_id: string;
        family_id: string;
        scope_partition_key: string;
        group_id: string | null;
        group_type: "external" | "family_private" | null;
        id: string;
        lease_token: string;
        message_thread_id: string | null;
        scope: "family" | "group" | "personal";
        source_count: number;
        sponsor_role: "member" | "owner" | "recovery_owner";
        sponsor_telegram_user_id: string;
        sponsor_user_id: string;
        telegram_chat_id: string | null;
        telegram_chat_type: "group" | "supergroup" | null;
        through_sequence: string;
        tool_allowlist: string[] | null;
      }>(
        `WITH candidates AS (
           SELECT batch.id FROM memory_review_batches AS batch
            JOIN memory_review_lanes AS candidate_lane ON candidate_lane.id = batch.lane_id
            JOIN application_conversations AS candidate_conversation
              ON candidate_conversation.id = batch.conversation_id
            LEFT JOIN telegram_groups AS candidate_group
              ON candidate_group.id = candidate_conversation.telegram_group_id
            WHERE batch.batch_kind = 'background' AND (batch.status = 'pending' OR
              (batch.status = 'leased' AND batch.lease_expires_at <= $1))
              AND batch.predecessor_sequence = candidate_lane.processed_through_sequence
              -- The owner switched review off: the batch waits until it is on again.
              AND COALESCE(candidate_group.memory_review_enabled, true)
              -- A deploy is waiting for the running turns: nothing new starts.
              AND NOT ${TURN_START_PAUSED_SQL}
            ORDER BY batch.created_at, batch.id FOR UPDATE OF batch SKIP LOCKED
            -- Leased and dispatching batches are on their way to running: they take the cap too.
            LIMIT LEAST($2::int, GREATEST(0, $4::int - (
              SELECT count(*)::int FROM memory_review_batches AS in_flight
               WHERE in_flight.batch_kind = 'background'
                 AND (in_flight.status IN ('dispatching', 'running')
                   OR (in_flight.status = 'leased' AND in_flight.lease_expires_at > $1)))))
         ), sponsors AS (
           -- A personal conversation is reviewed as its owner; a group as the family owner.
           SELECT conversation.id AS conversation_id, membership.user_id, membership.role
             FROM application_conversations AS conversation
             JOIN family_memberships AS membership
               ON membership.family_id = conversation.family_id
              AND membership.user_id = COALESCE(
                conversation.owner_user_id,
                (SELECT family_owner.user_id FROM family_memberships AS family_owner
                  WHERE family_owner.family_id = conversation.family_id
                    AND family_owner.role = 'owner' LIMIT 1))
         )
         UPDATE memory_review_batches AS batch
            SET status = 'leased', lease_token = gen_random_uuid(),
                lease_expires_at = $1 + $3 * interval '1 millisecond', updated_at = $1
           FROM candidates, memory_review_lanes AS lane,
                application_conversations AS conversation
                LEFT JOIN telegram_groups AS telegram_group
                  ON telegram_group.id = conversation.telegram_group_id,
                sponsors, users AS sponsor
          WHERE batch.id = candidates.id AND lane.id = batch.lane_id
            AND conversation.id = batch.conversation_id
            AND sponsors.conversation_id = conversation.id AND sponsor.id = sponsors.user_id
         RETURNING batch.id, batch.conversation_id, batch.through_sequence::text,
                   batch.source_count, batch.lease_token::text, lane.message_thread_id::text,
                   lane.context_floor_sequence::text,
                   conversation.family_id, conversation.scope::text,
                   conversation.scope_partition_key,
                   conversation.telegram_chat_id AS conversation_chat_id,
                   telegram_group.id AS group_id, telegram_group.type::text AS group_type,
                   telegram_group.telegram_chat_id,
                   telegram_group.telegram_chat_type::text AS telegram_chat_type,
                   telegram_group.tool_allowlist,
                   sponsors.role::text AS sponsor_role,
                   sponsor.id AS sponsor_user_id,
                   sponsor.telegram_user_id AS sponsor_telegram_user_id`,
        [input.now, input.limit, input.leaseMilliseconds, maxInFlight],
      );
      const claims: MemoryReviewClaim[] = [];
      for (const row of claimed.rows) {
        const personal = row.scope === "personal";
        if (!personal && (row.group_id === null || row.group_type === null))
          throw new AppError(
            "AGENT_MEMORY_REVIEW_SPONSOR_INVALID",
            "Не удалось определить владельца проверки памяти",
          );
        const sources = await client.query<SourceRow>(
          `SELECT message.id, message.sequence_id::text, message.actor_kind, message.actor_id,
                  message.message_thread_id::text, message.sender_username,
                  message.sender_display_name, message.sender_tag, message.message_kind, message.content_text,
                  message.reply_to_sequence_id::text, message.sent_at, message.telegram_user_id,
                  ${replySpeakerSqlAfter("$2::bigint")}
             FROM memory_review_batch_sources AS source
             JOIN telegram_group_messages AS message ON message.id = source.timeline_entry_id
            WHERE source.batch_id = $1 ORDER BY source.timeline_sequence`,
          // Nothing from before review was last turned back on, a reply's target included.
          [row.id, row.context_floor_sequence],
        );
        if (sources.rows.length !== row.source_count)
          throw new AppError(
            "AGENT_MEMORY_REVIEW_SOURCE_SET_INVALID",
            "Пакет проверки памяти не содержит ожидаемые сообщения",
          );
        const entries = sources.rows.map(project);
        const preceding = await precedingContext(client, {
          contextFloorSequence: row.context_floor_sequence,
          conversationId: row.conversation_id,
          firstSequence: sources.rows[0]!.sequence_id,
          messageThreadId: row.message_thread_id,
        });
        const contextInput = {
          authorTelegramUserIds: [
            ...new Set(
              sources.rows.flatMap((source) =>
                source.telegram_user_id === null ? [] : [source.telegram_user_id],
              ),
            ),
          ],
          familyId: row.family_id,
          scope: row.scope,
          scopePartitionKey: row.scope_partition_key,
        };
        const existing = await loadReviewMemoryContext(client, contextInput);
        const slots = await loadReviewSubjectSlots(client, {
          ...contextInput,
          authorUsernames: [
            ...new Set(
              sources.rows.flatMap((source) =>
                source.sender_username === null ? [] : [source.sender_username],
              ),
            ),
          ],
        });
        claims.push({
          batchId: row.id,
          conversationId: row.conversation_id,
          entries,
          familyId: row.family_id,
          groupId: personal ? null : row.group_id,
          groupType: personal ? null : row.group_type,
          leaseToken: row.lease_token,
          messageThreadId: row.message_thread_id,
          // A personal silent review writes personal memory only: its sources come from one
          // person's chat, and the explicit-source check would reject a family claim anyway.
          memoryScopes: [row.scope],
          ownerTelegramUserId: row.sponsor_telegram_user_id,
          ownerUserId: row.sponsor_user_id,
          prompt: [
            formatExistingMemoryForReview(existing, slots),
            formatPrecedingContextForReview(preceding),
            formatMemoryReviewBatchPrompt(entries),
          ]
            .filter((block) => block.length > 0)
            .join("\n\n"),
          role: row.group_type === "external" ? "external" : personal ? row.sponsor_role : "owner",
          scope: row.scope,
          sourceCount: entries.length,
          sourceEntryIds: sources.rows.map((source) => source.id),
          status: "pending",
          telegramChatId: personal
            ? row.conversation_chat_id
            : (row.telegram_chat_id ?? row.conversation_chat_id),
          telegramChatType: personal ? "private" : (row.telegram_chat_type ?? "supergroup"),
          toolAllowlist: row.tool_allowlist ?? [],
          throughSequence: row.through_sequence,
        });
      }
      await client.query("COMMIT");
      if (discarded > 0) {
        console.info(
          JSON.stringify({ code: "AGENT_MEMORY_REVIEW_BATCHES_DISCARDED", batches: discarded }),
        );
      }
      return claims;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  async markDispatchStarted(
    batch: MemoryReviewClaim,
    applicationSessionId: string,
  ): Promise<boolean> {
    const result = await database().query(
      `UPDATE memory_review_batches AS batch
          SET status = 'dispatching', application_session_id = $3, updated_at = now()
        WHERE batch.id = $1 AND batch.status = 'leased' AND batch.lease_token = $2
          -- Review turned back on moved the cursor past it: the batch is behind for good.
          AND batch.predecessor_sequence = (SELECT lane.processed_through_sequence
                                              FROM memory_review_lanes AS lane
                                             WHERE lane.id = batch.lane_id)
          -- Switched off after the lease: nothing starts (Codex review, 6 November 2026).
          AND COALESCE((SELECT telegram_group.memory_review_enabled
                          FROM application_conversations AS conversation
                          JOIN telegram_groups AS telegram_group ON telegram_group.id = conversation.telegram_group_id
                         WHERE conversation.id = batch.conversation_id), true)`,
      [batch.batchId, batch.leaseToken, applicationSessionId],
    );
    return result.rowCount === 1;
  },

  async markRunning(
    batch: MemoryReviewClaim,
    input: { applicationSessionId: string; eveSessionId: string },
  ): Promise<void> {
    const result = await database().query(
      `UPDATE memory_review_batches
          SET status = 'running', eve_session_id = $4,
              started_at = coalesce(started_at, now()), updated_at = now(),
              lease_token = NULL, lease_expires_at = NULL
        WHERE id = $1 AND application_session_id = $3
          AND ((status = 'dispatching' AND lease_token = $2) OR
               (status = 'running' AND eve_session_id = $4))`,
      [batch.batchId, batch.leaseToken, input.applicationSessionId, input.eveSessionId],
    );
    if (result.rowCount !== 1)
      throw new AppError(
        "AGENT_MEMORY_REVIEW_RUNNING_STATE_INVALID",
        "Не удалось подтвердить запуск проверки памяти",
      );
  },
};
