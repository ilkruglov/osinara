/**
 * Members of a family and their removal by the owner (plan 2026-12-08-product-fixes).
 *
 * Exports:
 * - `FamilyMember`, `RemovedFamilyMember`: a member as the list shows it, a removal's result.
 * - `FamilyMemberRepository`, `familyMemberRepository`: list the family, remove one member.
 *
 * Key constructs:
 * - Removal deletes the membership row only (owner's decision «скрыть, вернуть»): nothing references
 *   it, the person's data stays keyed by `users.id`, and a new invitation brings it back. Access is
 *   read live on every message, so the deletion cuts it everywhere; the membership trigger retires
 *   the person's private sessions (migration 013).
 * - The remover is locked as the current owner (`requireLockedOwner`). The target is the exact
 *   membership the list showed, by Telegram id, name and joining time: an approval left from before
 *   a re-invitation removes nobody. The same operation key replays its first result.
 * - The person's unanswered approvals in this family's private chat and family groups are closed
 *   without resuming their turn: no right of theirs is left to resume it under, and the timeout could
 *   never settle them (it cannot prove the approver). They are closed as timed out, so none of them is
 *   ever evidence of an approval (`approval-evidence.ts`). Their approvals elsewhere, as a guest of an
 *   external group, stay. A group turn parked on an approval lives in its own task session
 *   (`parkSession`), so the group's conversation goes on; that task ends as `failed` and is retired
 *   for cleanup. A scheduled run waiting for such a button ends `failed` the same way, and its
 *   schedule is released (`finishActiveAgentScheduleRun`): left running, it stayed leased for good.
 * - The list is read by the current owner only, checked under a lock as the removal is.
 */
import type { PoolClient } from "pg";

import { finishActiveAgentScheduleRun } from "../agent-schedules/agent-schedule-run-completion.js";
import { AppError } from "../app-error.js";
import { database } from "../database.js";
import type { FamilyRole } from "../family-access.js";
import { requireLockedOwner } from "../family-repository-checks.js";

const REMOVED_EVENT = "family_member.removed";

export interface FamilyMember {
  readonly displayName: string;
  /** When this membership began, to the millisecond: a removal names the exact membership. */
  readonly memberSince: string;
  readonly role: FamilyRole;
  readonly telegramUserId: string;
}

export interface RemovedFamilyMember {
  readonly closedApprovals: number;
  readonly displayName: string;
  readonly replayed: boolean;
  readonly telegramUserId: string;
}

export interface FamilyMemberRepository {
  listMembers(familyId: string, requestedBy: string): Promise<FamilyMember[]>;
  removeMember(input: {
    familyId: string;
    memberDisplayName: string;
    memberSince: string;
    memberTelegramUserId: string;
    operationKey: string;
    removedBy: string;
  }): Promise<RemovedFamilyMember>;
}

function staleList(): AppError {
  return new AppError(
    "AGENT_FAMILY_MEMBER_STALE",
    "Список участников устарел: запросите его заново и повторите",
  );
}

async function readMembers(client: PoolClient, familyId: string): Promise<FamilyMember[]> {
  const result = await client.query<{
    display_name: string;
    member_since: Date;
    role: FamilyMember["role"];
    telegram_user_id: string;
  }>(
    `SELECT person.display_name, membership.role, person.telegram_user_id,
              date_trunc('milliseconds', membership.created_at) AS member_since
       FROM family_memberships membership
       JOIN users person ON person.id = membership.user_id
       WHERE membership.family_id = $1
       ORDER BY membership.created_at, person.telegram_user_id`,
    [familyId],
  );
  return result.rows.map((row) => ({
    displayName: row.display_name,
    memberSince: row.member_since.toISOString(),
    role: row.role,
    telegramUserId: row.telegram_user_id,
  }));
}

export const familyMemberRepository: FamilyMemberRepository = {
  async listMembers(familyId, requestedBy) {
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      await requireLockedOwner(client, familyId, requestedBy);
      const members = await readMembers(client, familyId);
      await client.query("COMMIT");
      return members;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  async removeMember(input) {
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      await requireLockedOwner(client, input.familyId, input.removedBy);
      const previous = await client.query<{ metadata: Record<string, unknown> }>(
        `SELECT metadata FROM audit_events
         WHERE family_id = $1 AND event_type = $2 AND metadata->>'operationKey' = $3`,
        [input.familyId, REMOVED_EVENT, input.operationKey],
      );
      const replay = previous.rows[0]?.metadata;
      if (replay) {
        await client.query("COMMIT");
        const text = (value: unknown) => (typeof value === "string" ? value : "");
        return {
          closedApprovals: typeof replay.closedApprovals === "number" ? replay.closedApprovals : 0,
          displayName: text(replay.displayName),
          replayed: true,
          telegramUserId: text(replay.telegramUserId),
        };
      }

      const target = await client.query<{
        display_name: string;
        member_since: Date;
        role: FamilyMember["role"];
        user_id: string;
      }>(
        `SELECT person.id AS user_id, person.display_name, membership.role,
                date_trunc('milliseconds', membership.created_at) AS member_since
         FROM family_memberships membership
         JOIN users person ON person.id = membership.user_id
         WHERE membership.family_id = $1 AND person.telegram_user_id = $2
         FOR UPDATE OF membership`,
        [input.familyId, input.memberTelegramUserId],
      );
      const member = target.rows[0];
      if (!member) {
        throw new AppError(
          "AGENT_FAMILY_MEMBER_NOT_FOUND",
          "Такого участника в семье нет: запросите список заново",
        );
      }
      if (member.role === "owner") {
        throw new AppError("AGENT_FAMILY_MEMBER_OWNER", "Владельца нельзя убрать из семьи");
      }
      if (
        member.display_name !== input.memberDisplayName ||
        member.member_since.toISOString() !== new Date(input.memberSince).toISOString()
      ) {
        throw staleList();
      }

      await client.query("DELETE FROM family_memberships WHERE family_id = $1 AND user_id = $2", [
        input.familyId,
        member.user_id,
      ]);
      const closed = await client.query<{ application_session_id: string }>(
        `UPDATE telegram_hitl_approvals
            SET consumed_at = now(), timed_out_at = now(),
                timeout_lease_token = NULL, timeout_lease_expires_at = NULL
          WHERE consumed_at IS NULL AND expected_telegram_user_id = $1
            AND application_session_id IN (
              SELECT id FROM conversation_sessions
              WHERE family_id = $2 AND scope IN ('personal', 'family')
            )
          RETURNING application_session_id`,
        [input.memberTelegramUserId, input.familyId],
      );
      const sessionIds = [...new Set(closed.rows.map((row) => row.application_session_id))];
      if (sessionIds.length > 0) {
        // Two facts per session, each written once: whether a button of someone else still waits in
        // it, and whether it ends now (a task or a scheduled run left waiting for none). An ended
        // one is retired like other ended sessions, for cleanup.
        await client.query(
          `WITH ending AS (
             SELECT session.id, waiting.has_pending,
                    session.kind IN ('task', 'scheduled') AND NOT waiting.has_pending AS ends
               FROM conversation_sessions session
               CROSS JOIN LATERAL (
                 SELECT EXISTS (
                   SELECT 1 FROM telegram_hitl_approvals pending
                    WHERE pending.application_session_id = session.id
                      AND pending.consumed_at IS NULL
                 ) AS has_pending
               ) waiting
              WHERE session.id = ANY($1::uuid[]) AND session.retired_at IS NULL
           )
           UPDATE conversation_sessions session
              SET pending_operation = ending.has_pending,
                  pending_request_id = CASE WHEN ending.has_pending THEN session.pending_request_id END,
                  task_state = CASE
                    WHEN ending.ends THEN 'failed'::conversation_task_state
                    ELSE session.task_state
                  END,
                  retired_at = CASE WHEN ending.ends THEN now() ELSE session.retired_at END,
                  delete_after = CASE
                    WHEN ending.ends THEN now() + interval '1 day'
                    ELSE session.delete_after
                  END
             FROM ending
            -- Read again after the row lock: a session retired meanwhile keeps its own times.
            WHERE session.id = ending.id AND session.retired_at IS NULL`,
          [sessionIds],
        );
        // A scheduled run that waited for one of those buttons ends with them: nothing resumes it,
        // and a run left running would hold its schedule leased for good (no one could delete it).
        const waiting = await client.query<{
          application_session_id: string;
          eve_session_id: string;
        }>(
          `SELECT application_session_id, eve_session_id FROM agent_schedule_runs
            WHERE application_session_id = ANY($1::uuid[]) AND status = 'running'
              AND eve_session_id IS NOT NULL`,
          [sessionIds],
        );
        for (const run of waiting.rows) {
          await finishActiveAgentScheduleRun(client, {
            applicationSessionId: run.application_session_id,
            completedAt: new Date(),
            errorCode: "AGENT_SCHEDULE_DESTINATION_REVOKED",
            eveSessionId: run.eve_session_id,
          });
        }
      }
      const removed = {
        closedApprovals: closed.rowCount ?? 0,
        displayName: member.display_name,
        telegramUserId: input.memberTelegramUserId,
      };
      await client.query(
        `INSERT INTO audit_events (family_id, actor_user_id, event_type, subject_id, metadata)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [
          input.familyId,
          input.removedBy,
          REMOVED_EVENT,
          member.user_id,
          JSON.stringify({ ...removed, operationKey: input.operationKey }),
        ],
      );
      await client.query("COMMIT");
      return { ...removed, replayed: false };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },
};
