/**
 * PostgreSQL Telegram group administration repository.
 *
 * Exports:
 * - `TelegramGroupRegistration`: complete persisted registration input.
 * - `TelegramGroupPolicyUpdate`: complete external-group policy replacement input.
 * - `TelegramGroupStatus`: complete read-only registration and policy projection.
 * - `TelegramGroupSessionRotation`: owner-requested canonical rotation for every group topic.
 * - `TelegramGroupAdministrationRepository`: injectable registration/removal/policy contract.
 * - `telegramGroupAdministrationRepository`: family-scoped group lifecycle operations.
 */
import type { PoolClient } from "pg";

import {
  SESSION_GROUP_ROTATION_LOCK_HASH_SEED,
  TELEGRAM_GROUP_TRUST_LOCK_HASH_SEED,
} from "../config.js";
import { AppError } from "./app-error.js";
import { database } from "./database.js";
import type {
  RegisteredGroupType,
  StandardTelegramGroupMessageMode,
  TelegramGroupMessageMode,
} from "./family-access.js";
import { requireLockedOwner } from "./family-repository-checks.js";
import { restartMemoryReviewAtJournalEnd } from "./memory-review/memory-review-lane-restart.js";
import { retryOnTransactionConflict } from "./transaction-conflict-retry.js";

/** Runs of an owner's group command that PostgreSQL aborted on a deadlock with a review turn. */
const GROUP_COMMAND_ATTEMPTS = 3;

interface TelegramGroupRegistrationBase {
  familyId: string;
  requestedBy: string;
  telegramChatId: string;
  title: string;
  toolAllowlist: string[];
}

export type TelegramGroupRegistration = TelegramGroupRegistrationBase &
  (
    | {
        messageMode: StandardTelegramGroupMessageMode;
        type: "family_private";
      }
    | {
        messageMode: TelegramGroupMessageMode;
        type: Exclude<RegisteredGroupType, "family_private">;
      }
  );

export interface TelegramGroupPolicyUpdate {
  familyId: string;
  /** Silent memory review of the group; absent leaves the switch as it is. */
  memoryReview?: boolean;
  messageMode: TelegramGroupMessageMode;
  requestedBy: string;
  telegramChatId: string;
  toolAllowlist: string[];
}

export interface TelegramGroupStatus {
  memoryReview: boolean;
  messageMode: TelegramGroupMessageMode;
  telegramChatId: string;
  title: string;
  toolAllowlist: string[];
  type: RegisteredGroupType;
}

export interface TelegramGroupSessionRotation {
  familyId: string;
  requestedBy: string;
  telegramChatId: string;
}

export interface TelegramGroupAdministrationRepository {
  listStatuses(input: { familyId: string; requestedBy: string }): Promise<TelegramGroupStatus[]>;
  registerGroup(input: TelegramGroupRegistration): Promise<{ groupId: string }>;
  removeRegistration(input: {
    familyId: string;
    requestedBy: string;
    telegramChatId: string;
  }): Promise<{ groupId: string }>;
  requestGroupSessionRotation(input: TelegramGroupSessionRotation): Promise<{
    groupId: string;
    requestedCanonicalSessions: number;
  }>;
  updatePolicy(input: TelegramGroupPolicyUpdate): Promise<{ groupId: string }>;
}

type GroupRemoval = Parameters<TelegramGroupAdministrationRepository["removeRegistration"]>[0];

async function registerGroupOnce(input: TelegramGroupRegistration): Promise<{ groupId: string }> {
  const client = await database().connect();
  try {
    await client.query("BEGIN");

    // Lock current ownership so a parked HITL action cannot outlive role revocation.
    await requireLockedOwner(client, input.familyId, input.requestedBy);

    // Receipt-time media policy and trust-zone replacement share this chat-level lock.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))", [
      input.telegramChatId,
      TELEGRAM_GROUP_TRUST_LOCK_HASH_SEED,
    ]);

    // A type change crosses a trust boundary, so replace the row and cascade all scoped data. The
    // row is held as NO KEY UPDATE (the upsert below changes no key either, and the DELETE takes the
    // stronger lock itself): a turn's preparation and a failing review hold the rotation lock or a
    // session row and then check this row for a foreign key, while a registration that drops the
    // image or documents right waits for them; FOR UPDATE made that a deadlock (repeat reviews,
    // 4 December 2026).
    const existing = await client.query<{
      family_id: string;
      id: string;
      tool_allowlist: string[];
      type: RegisteredGroupType;
    }>(
      `SELECT id, family_id, type, tool_allowlist
     FROM telegram_groups
     WHERE telegram_chat_id = $1
     FOR NO KEY UPDATE`,
      [input.telegramChatId],
    );
    const current = existing.rows[0];
    if (current && current.family_id !== input.familyId) {
      throw new AppError(
        "AGENT_GROUP_REGISTRATION_CONFLICT",
        "Группа уже принадлежит другой семье",
      );
    }
    if (current && current.type !== input.type) {
      await client.query("DELETE FROM telegram_groups WHERE id = $1", [current.id]);
    }

    // A conflicting chat owned by another family is never reassigned through an upsert.
    const result = await client.query<{ id: string }>(
      `INSERT INTO telegram_groups
       (family_id, telegram_chat_id, title, type, tool_allowlist, message_mode)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (telegram_chat_id)
     DO UPDATE SET title = EXCLUDED.title,
                   type = EXCLUDED.type,
                   tool_allowlist = EXCLUDED.tool_allowlist,
                   message_mode = EXCLUDED.message_mode
     WHERE telegram_groups.family_id = EXCLUDED.family_id
     RETURNING id`,
      [
        input.familyId,
        input.telegramChatId,
        input.title,
        input.type,
        input.toolAllowlist,
        input.messageMode,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new AppError(
        "AGENT_GROUP_REGISTRATION_CONFLICT",
        "Группа уже принадлежит другой семье",
      );
    }
    // The same group keeps its sessions; a dropped image right starts them anew, as a policy update
    // does, in this transaction (a type change deleted them above). The rotation lock serializes it
    // with a topic's first preparation; held NO KEY UPDATE, the row does not cycle with it.
    if (
      current !== undefined &&
      current.type === input.type &&
      revokesContextRight(current, input)
    ) {
      await requestCanonicalRotation(client, input.familyId, row.id);
    }

    await client.query("COMMIT");
    return { groupId: row.id };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function removeRegistrationOnce(input: GroupRemoval): Promise<{ groupId: string }> {
  const client = await database().connect();
  try {
    await client.query("BEGIN");

    // Keep authorization and deletion in one transaction to close the HITL revocation race.
    await requireLockedOwner(client, input.familyId, input.requestedBy);

    // Prevent removal from overtaking an in-flight media trust-zone decision.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))", [
      input.telegramChatId,
      TELEGRAM_GROUP_TRUST_LOCK_HASH_SEED,
    ]);

    // Both group keys remain mandatory so another family's registration is never deleted.
    const result = await client.query<{ id: string }>(
      `DELETE FROM telegram_groups
     WHERE family_id = $1 AND telegram_chat_id = $2
     RETURNING id`,
      [input.familyId, input.telegramChatId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new AppError(
        "AGENT_GROUP_NOT_FOUND",
        "Группа не найдена в вашей семье. Проверьте идентификатор Telegram-чата",
      );
    }
    await client.query("COMMIT");
    return { groupId: row.id };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * External group rights whose content stays in the session history and goes to the model with
 * every next turn: photos inline, documents by their DeepSeek file id (plan 2026-12-03).
 */
const CONTEXT_RIGHTS: readonly string[] = ["inspect_workspace_image", "read_documents"];

function revokesContextRight(
  current: { tool_allowlist: readonly string[] },
  next: { toolAllowlist: readonly string[] },
): boolean {
  return CONTEXT_RIGHTS.some(
    (right) => current.tool_allowlist.includes(right) && !next.toolAllowlist.includes(right),
  );
}

/**
 * Asks every active canonical session of the group to start anew with its next turn, inside the
 * caller's transaction; the number of sessions asked.
 */
async function requestCanonicalRotation(
  client: PoolClient,
  familyId: string,
  groupId: string,
): Promise<number> {
  // Session preparation takes the same group-wide lock before its route lock. Once acquired, the
  // following statement sees every canonical generation committed before this request.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))", [
    groupId,
    SESSION_GROUP_ROTATION_LOCK_HASH_SEED,
  ]);
  // Canonical rows represent main chat and forum topics. Parked task sessions retain the exact Eve
  // state and requester binding needed to finish or deny their pending operation safely.
  const rotated = await client.query<{ id: string }>(
    `UPDATE conversation_sessions
        SET rotation_requested_at = now()
      WHERE family_id = $1
        AND group_id = $2
        AND kind = 'canonical'
        AND retired_at IS NULL
      RETURNING id`,
    [familyId, groupId],
  );
  return rotated.rowCount ?? 0;
}

export const telegramGroupAdministrationRepository: TelegramGroupAdministrationRepository = {
  async listStatuses(input) {
    const client = await database().connect();
    try {
      await client.query("BEGIN");

      // Keep the current owner membership locked until the family-scoped policy read completes.
      await requireLockedOwner(client, input.familyId, input.requestedBy);

      // Return the exact persisted configuration; effective external base tools are added by the
      // model-facing tool from the same static catalog used by execution policy.
      const result = await client.query<{
        memory_review_enabled: boolean;
        message_mode: TelegramGroupMessageMode;
        telegram_chat_id: string;
        title: string;
        tool_allowlist: string[];
        type: RegisteredGroupType;
      }>(
        `SELECT telegram_chat_id, title, type, message_mode, tool_allowlist, memory_review_enabled
           FROM telegram_groups
          WHERE family_id = $1
          ORDER BY lower(title), telegram_chat_id`,
        [input.familyId],
      );
      await client.query("COMMIT");
      return result.rows.map((row) => ({
        memoryReview: row.memory_review_enabled,
        messageMode: row.message_mode,
        telegramChatId: row.telegram_chat_id,
        title: row.title,
        toolAllowlist: row.tool_allowlist,
        type: row.type,
      }));
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  registerGroup(input) {
    // A review turn failing meanwhile holds its batch and lane, then alerts the owner with a row
    // referencing this group, while the type change's cascade waits for that lane: PostgreSQL aborts one
    // side with 40P01, and the owner's command runs again (repeat review, 23 November 2026); the
    // retry itself may meet the same turn's next lock, so up to three runs.
    return retryOnTransactionConflict(() => registerGroupOnce(input), GROUP_COMMAND_ATTEMPTS);
  },

  async requestGroupSessionRotation(input) {
    const client = await database().connect();
    try {
      await client.query("BEGIN");

      // Authorization is current at mutation time, not inherited from the private session snapshot.
      await requireLockedOwner(client, input.familyId, input.requestedBy);

      // Serialize exact-chat administration so registration replacement or removal cannot race
      // selection of the trust zone whose canonical sessions are being rotated.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))", [
        input.telegramChatId,
        TELEGRAM_GROUP_TRUST_LOCK_HASH_SEED,
      ]);
      const registered = await client.query<{ id: string }>(
        `SELECT id
           FROM telegram_groups
          WHERE family_id = $1 AND telegram_chat_id = $2
          FOR SHARE`,
        [input.familyId, input.telegramChatId],
      );
      const group = registered.rows[0];
      if (!group) {
        throw new AppError(
          "AGENT_GROUP_NOT_FOUND",
          "Группа с таким telegramChatId не зарегистрирована в вашей семье. " +
            'Вызовите manage_telegram_group ровно с {"action":"status"}, ' +
            "выберите нужную группу и повторите готовый startNewContextInput из результата",
        );
      }

      const requestedCanonicalSessions = await requestCanonicalRotation(
        client,
        input.familyId,
        group.id,
      );
      await client.query("COMMIT");
      return { groupId: group.id, requestedCanonicalSessions };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  removeRegistration(input) {
    // The cascade meets a failing review turn as `registerGroup` does.
    return retryOnTransactionConflict(() => removeRegistrationOnce(input), GROUP_COMMAND_ATTEMPTS);
  },

  async updatePolicy(input) {
    const client = await database().connect();
    try {
      await client.query("BEGIN");

      // Recheck current ownership under a shared row lock after HITL and before any side effect.
      await requireLockedOwner(client, input.familyId, input.requestedBy);

      // Serialize against registration, removal, and receipt-time trust decisions for this chat.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))", [
        input.telegramChatId,
        TELEGRAM_GROUP_TRUST_LOCK_HASH_SEED,
      ]);

      // Lock the existing identity in place; policy updates never replace a trust-zone row. No key
      // changes, so the lock leaves rows that reference the group (a review's owner alert) free to
      // be inserted: `FOR UPDATE` deadlocked a failing review turn that holds its lane while the
      // restart below waits on that lane (final review, 22 November 2026).
      const existing = await client.query<{
        family_id: string;
        id: string;
        memory_review_enabled: boolean;
        tool_allowlist: string[];
        type: RegisteredGroupType;
      }>(
        `SELECT id, family_id, type, memory_review_enabled, tool_allowlist
         FROM telegram_groups
         WHERE telegram_chat_id = $1
         FOR NO KEY UPDATE`,
        [input.telegramChatId],
      );
      const group = existing.rows[0];
      if (!group || group.family_id !== input.familyId) {
        throw new AppError(
          "AGENT_GROUP_NOT_FOUND",
          "Группа не найдена в вашей семье. Проверьте идентификатор Telegram-чата",
        );
      }
      if (group.type === "family_private") {
        throw new AppError(
          "AGENT_GROUP_POLICY_UPDATE_UNSUPPORTED",
          "Политику инструментов можно изменить только у существующей внешней группы",
        );
      }

      // One statement replaces the policy fields atomically without firing deletion cascades; the
      // review switch changes only when the update names it.
      const result = await client.query<{ id: string }>(
        `UPDATE telegram_groups
         SET message_mode = $1, tool_allowlist = $2,
             memory_review_enabled = COALESCE($4, memory_review_enabled)
         WHERE id = $3
         RETURNING id`,
        [input.messageMode, input.toolAllowlist, group.id, input.memoryReview ?? null],
      );
      const row = result.rows[0];
      if (!row) {
        throw new AppError(
          "AGENT_GROUP_POLICY_UPDATE_FAILED",
          "Не удалось обновить политику группы. Повторите попытку",
        );
      }
      // Review turned back on starts from now (owner, 22 November 2026): the journal keeps every
      // entry, and the period it was off would otherwise be reviewed, and paid for, in full.
      if (input.memoryReview === true && group.memory_review_enabled === false) {
        await restartMemoryReviewAtJournalEnd(client, group.id);
      }
      // The group's photos and documents are in its session history and go to the model with every
      // next turn; a revoked image or documents right starts the context anew (plan 2026-12-03).
      if (revokesContextRight(group, input)) {
        await requestCanonicalRotation(client, input.familyId, group.id);
      }

      await client.query("COMMIT");
      return { groupId: row.id };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },
};
