/**
 * Groups Mia was added to before they were registered (plan 2026-12-08-product-fixes).
 *
 * Exports:
 * - `GroupJoinNotice`, `PendingGroup`: a notice to send and a group waiting to be registered.
 * - `GroupJoinRepository`, `groupJoinRepository`: record a join or a leave, claim unsent notices,
 *   list a family's pending groups.
 *
 * Key constructs:
 * - A row exists only when the person who added Mia is a member of a family (the owner's decision:
 *   a stranger's group stays unseen) and the chat is not registered yet; the row belongs to that
 *   person's family.
 * - A notice is claimed before it is sent (`notified_at`), as the other owner alerts are: a crash
 *   after the claim loses that one notice rather than repeating it on every tick.
 */
import { database } from "../database.js";

/** More than a tick ever finds: one owner hears of a burst over the next minutes. */
const CLAIM_LIMIT = 20;

export interface GroupJoinNotice {
  readonly addedByName: string | null;
  readonly addedByOwner: boolean;
  readonly ownerTelegramUserId: string;
  readonly telegramChatId: string;
  readonly title: string;
}

export interface PendingGroup {
  readonly telegramChatId: string;
  readonly title: string;
}

export interface GroupJoinRepository {
  claimUnsent(): Promise<GroupJoinNotice[]>;
  listPending(familyId: string): Promise<PendingGroup[]>;
  recordJoin(input: {
    addedByTelegramUserId: string;
    chatId: string;
    joinedAt: Date;
    title: string;
  }): Promise<void>;
  /**
   * Forgets the notice of the stay that ended at `leftAt`. A leave older than the recorded join is
   * a repeated delivery of an earlier stay's update and removes nothing.
   */
  recordLeave(chatId: string, leftAt: Date): Promise<void>;
}

export const groupJoinRepository: GroupJoinRepository = {
  async recordJoin(input) {
    await database().query(
      `INSERT INTO telegram_group_join_notices
         (telegram_chat_id, family_id, title, added_by_user_id, joined_at)
       SELECT $1, membership.family_id, $2, adder.id, $4
       FROM users adder
       JOIN family_memberships membership ON membership.user_id = adder.id
       WHERE adder.telegram_user_id = $3
         AND NOT EXISTS (SELECT 1 FROM telegram_groups registered WHERE registered.telegram_chat_id = $1)
       -- A later join over a kept row means Mia left and came back and the leave has not arrived:
       -- the row becomes the new stay's and is told again, and the late leave finds nothing older
       -- to remove. The same join delivered twice changes nothing.
       ON CONFLICT (telegram_chat_id) DO UPDATE
          SET family_id = EXCLUDED.family_id,
              title = EXCLUDED.title,
              added_by_user_id = EXCLUDED.added_by_user_id,
              joined_at = EXCLUDED.joined_at,
              notified_at = NULL
        WHERE telegram_group_join_notices.joined_at < EXCLUDED.joined_at`,
      [input.chatId, input.title, input.addedByTelegramUserId, input.joinedAt],
    );
  },

  async recordLeave(chatId, leftAt) {
    await database().query(
      "DELETE FROM telegram_group_join_notices WHERE telegram_chat_id = $1 AND joined_at <= $2",
      [chatId, leftAt],
    );
  },

  async claimUnsent() {
    const result = await database().query<{
      added_by_name: string | null;
      added_by_owner: boolean;
      owner_telegram_user_id: string;
      telegram_chat_id: string;
      title: string;
    }>(
      `WITH due AS (
         SELECT notice.telegram_chat_id
         FROM telegram_group_join_notices notice
         WHERE notice.notified_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM telegram_groups registered
             WHERE registered.telegram_chat_id = notice.telegram_chat_id
           )
           -- Claimed only with someone to tell: a family without an owner keeps it for later.
           AND EXISTS (
             SELECT 1 FROM family_memberships owner_membership
             WHERE owner_membership.family_id = notice.family_id
               AND owner_membership.role = 'owner'
           )
         ORDER BY notice.joined_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       ), claimed AS (
         UPDATE telegram_group_join_notices notice
            SET notified_at = now()
           FROM due
          WHERE notice.telegram_chat_id = due.telegram_chat_id
          RETURNING notice.telegram_chat_id, notice.title, notice.family_id, notice.added_by_user_id
       )
       SELECT claimed.telegram_chat_id, claimed.title,
              owner_user.telegram_user_id AS owner_telegram_user_id,
              adder.display_name AS added_by_name,
              coalesce(adder.id = owner_user.id, false) AS added_by_owner
       FROM claimed
       JOIN family_memberships owner_membership
         ON owner_membership.family_id = claimed.family_id AND owner_membership.role = 'owner'
       JOIN users owner_user ON owner_user.id = owner_membership.user_id
       LEFT JOIN users adder ON adder.id = claimed.added_by_user_id
       ORDER BY claimed.telegram_chat_id`,
      [CLAIM_LIMIT],
    );
    return result.rows.map((row) => ({
      addedByName: row.added_by_name,
      addedByOwner: row.added_by_owner,
      ownerTelegramUserId: row.owner_telegram_user_id,
      telegramChatId: row.telegram_chat_id,
      title: row.title,
    }));
  },

  async listPending(familyId) {
    const result = await database().query<{ telegram_chat_id: string; title: string }>(
      `SELECT notice.telegram_chat_id, notice.title
       FROM telegram_group_join_notices notice
       WHERE notice.family_id = $1
         AND NOT EXISTS (
           SELECT 1 FROM telegram_groups registered
           WHERE registered.telegram_chat_id = notice.telegram_chat_id
         )
       ORDER BY notice.joined_at, notice.telegram_chat_id`,
      [familyId],
    );
    return result.rows.map((row) => ({
      telegramChatId: row.telegram_chat_id,
      title: row.title,
    }));
  },
};
