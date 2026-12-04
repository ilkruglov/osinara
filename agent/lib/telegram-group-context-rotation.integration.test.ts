/**
 * Owner-requested Telegram group context rotation PostgreSQL tests.
 *
 * Constructs covered:
 * - All active canonical sessions in one registered group receive a rotation request.
 * - Pending tasks and sessions belonging to another group remain unchanged.
 * - The next turn in each affected topic creates a fresh canonical generation.
 * - Revoking an external group's image right rotates its canonical sessions: the photos are in the
 *   session history and went on to the model (plan 2026-12-03, review 4 December 2026); a policy
 *   update that keeps or grants the right leaves the sessions as they are.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { SESSION_GROUP_ROTATION_LOCK_HASH_SEED } from "../config.js";
import { closeDatabase, database } from "./database.js";
import { sessionRepository } from "./sessions/session-repository.js";
import { telegramGroupAdministrationRepository } from "./telegram-group-administration-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

async function fixture() {
  const family = await database().query<{ id: string }>(
    "INSERT INTO families (name) VALUES ('Group context rotation') RETURNING id",
  );
  const owner = await database().query<{ id: string }>(
    "INSERT INTO users (telegram_user_id, display_name) VALUES ('rotation-owner', 'Owner') RETURNING id",
  );
  await database().query(
    "INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')",
    [family.rows[0]!.id, owner.rows[0]!.id],
  );
  const groups = await database().query<{ id: string; telegram_chat_id: string }>(
    `INSERT INTO telegram_groups
       (family_id, telegram_chat_id, title, type, message_mode)
     VALUES
       ($1, '-100-rotation', 'Rotation target', 'external', 'addressed_only'),
       ($1, '-100-other', 'Other group', 'external', 'addressed_only')
     RETURNING id, telegram_chat_id`,
    [family.rows[0]!.id],
  );
  return {
    familyId: family.rows[0]!.id,
    groupId: groups.rows.find((row) => row.telegram_chat_id === "-100-rotation")!.id,
    otherGroupId: groups.rows.find((row) => row.telegram_chat_id === "-100-other")!.id,
    ownerId: owner.rows[0]!.id,
  };
}

/** Resolves once this many statements containing the given text wait for a lock in this database. */
async function waitForLockWaiter(statement: string, waiters = 1): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const waiting = await database().query<{ count: string }>(
      `SELECT count(*) FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND position($1 in query) > 0`,
      [statement],
    );
    if (Number(waiting.rows[0]?.count) >= waiters) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Fewer than ${waiters} "${statement}" waited for a lock within 2 s`);
}

function canonicalInput(
  data: Awaited<ReturnType<typeof fixture>>,
  groupId: string,
  topicId: number | null,
  now = new Date("2026-08-04T08:00:00.000Z"),
) {
  const topic = topicId === null ? "main" : `topic:${topicId}`;
  return {
    baseContinuationToken: `osinara:group:${groupId}:${topic}`,
    familyId: data.familyId,
    groupId,
    kind: "canonical" as const,
    now,
    scope: "group" as const,
    telegramForumTopicId: topicId,
    userId: null,
  };
}

describeWithDatabase("Telegram group context rotation repository", () => {
  beforeEach(async () => {
    await database().query(
      "TRUNCATE telegram_hitl_approvals, conversation_session_routes, conversation_sessions, conversation_route_generations, telegram_groups, family_memberships, users, families CASCADE",
    );
  });
  afterAll(closeDatabase);

  it("rotates every canonical topic while preserving pending tasks and other groups", async () => {
    const data = await fixture();
    const main = await sessionRepository.prepareTurn(canonicalInput(data, data.groupId, null));
    const pendingTask = await sessionRepository.prepareTurn(canonicalInput(data, data.groupId, 77));
    await sessionRepository.parkSession({
      applicationSessionId: pendingTask.id,
      pendingRequestId: "request-77",
      requesterTelegramUserId: "rotation-owner",
      requesterUserId: data.ownerId,
    });
    const topic = await sessionRepository.prepareTurn(canonicalInput(data, data.groupId, 77));
    const other = await sessionRepository.prepareTurn(
      canonicalInput(data, data.otherGroupId, null),
    );

    await expect(
      telegramGroupAdministrationRepository.requestGroupSessionRotation({
        familyId: data.familyId,
        requestedBy: data.ownerId,
        telegramChatId: "-100-rotation",
      }),
    ).resolves.toEqual({
      groupId: data.groupId,
      requestedCanonicalSessions: 2,
    });
    const states = await database().query<{
      id: string;
      rotation_requested: boolean;
    }>(
      `SELECT id, rotation_requested_at IS NOT NULL AS rotation_requested
         FROM conversation_sessions
        WHERE id = ANY($1::uuid[])
        ORDER BY id`,
      [[main.id, pendingTask.id, topic.id, other.id]],
    );
    const byId = new Map(states.rows.map((row) => [row.id, row.rotation_requested]));
    expect(byId.get(main.id)).toBe(true);
    expect(byId.get(topic.id)).toBe(true);
    expect(byId.get(pendingTask.id)).toBe(false);
    expect(byId.get(other.id)).toBe(false);

    const nextTurnAt = new Date("2026-08-04T08:01:00.000Z");
    const rotatedMain = await sessionRepository.prepareTurn(
      canonicalInput(data, data.groupId, null, nextTurnAt),
    );
    const rotatedTopic = await sessionRepository.prepareTurn(
      canonicalInput(data, data.groupId, 77, nextTurnAt),
    );
    expect(rotatedMain).toMatchObject({ generation: main.generation + 1, rotated: true });
    expect(rotatedMain.id).not.toBe(main.id);
    expect(rotatedTopic).toMatchObject({ generation: topic.generation + 1, rotated: true });
    expect(rotatedTopic.id).not.toBe(topic.id);
  });

  it("rotates the group's sessions when its image right is revoked, and only then", async () => {
    const data = await fixture();
    await database().query(
      "UPDATE telegram_groups SET tool_allowlist = ARRAY['inspect_workspace_image', 'web_search'] WHERE id = $1",
      [data.groupId],
    );
    const main = await sessionRepository.prepareTurn(canonicalInput(data, data.groupId, null));
    const rotationRequested = async () =>
      (
        await database().query<{ requested: boolean }>(
          "SELECT rotation_requested_at IS NOT NULL AS requested FROM conversation_sessions WHERE id = $1",
          [main.id],
        )
      ).rows[0]!.requested;
    const update = (toolAllowlist: string[]) =>
      telegramGroupAdministrationRepository.updatePolicy({
        familyId: data.familyId,
        messageMode: "addressed_only",
        requestedBy: data.ownerId,
        telegramChatId: "-100-rotation",
        toolAllowlist,
      });

    await update(["inspect_workspace_image"]);
    expect(await rotationRequested()).toBe(false);

    await update(["web_search"]);
    expect(await rotationRequested()).toBe(true);
  });

  // Plan 2026-12-03, part 2: the group's documents are in its session history by file id, and
  // DeepSeek reads them again with every next turn.
  it("rotates the group's sessions when its documents right is revoked", async () => {
    const data = await fixture();
    await database().query(
      "UPDATE telegram_groups SET tool_allowlist = ARRAY['read_documents', 'web_search'] WHERE id = $1",
      [data.groupId],
    );
    const main = await sessionRepository.prepareTurn(canonicalInput(data, data.groupId, null));

    await telegramGroupAdministrationRepository.updatePolicy({
      familyId: data.familyId,
      messageMode: "addressed_only",
      requestedBy: data.ownerId,
      telegramChatId: "-100-rotation",
      toolAllowlist: ["web_search"],
    });

    const state = await database().query<{ requested: boolean }>(
      "SELECT rotation_requested_at IS NOT NULL AS requested FROM conversation_sessions WHERE id = $1",
      [main.id],
    );
    expect(state.rows[0]?.requested).toBe(true);
  });

  // Repeat review, 4 December 2026: registering the group again with the same type replaced its
  // rights without the rotation a policy update makes.
  it("rotates the group's sessions when a new registration drops its image right", async () => {
    const data = await fixture();
    await database().query(
      "UPDATE telegram_groups SET tool_allowlist = ARRAY['inspect_workspace_image'] WHERE id = $1",
      [data.groupId],
    );
    const main = await sessionRepository.prepareTurn(canonicalInput(data, data.groupId, null));

    await telegramGroupAdministrationRepository.registerGroup({
      familyId: data.familyId,
      messageMode: "addressed_only",
      requestedBy: data.ownerId,
      telegramChatId: "-100-rotation",
      title: "Rotation target",
      toolAllowlist: ["web_search"],
      type: "external",
    });

    const state = await database().query<{ requested: boolean }>(
      "SELECT rotation_requested_at IS NOT NULL AS requested FROM conversation_sessions WHERE id = $1",
      [main.id],
    );
    expect(state.rows[0]?.requested).toBe(true);
  });

  // Repeat reviews, 4 December 2026: a registration that drops the image right marks the group's
  // sessions in its own transaction. A turn's preparation (and a failing review) holds a session
  // row and then checks the group row for a foreign key; the registration must hold the group row
  // only as NO KEY UPDATE while it waits for that session, or PostgreSQL aborts one side.
  it("lets a session holder check the group row while a registration waits to rotate", async () => {
    const data = await fixture();
    await database().query(
      "UPDATE telegram_groups SET tool_allowlist = ARRAY['inspect_workspace_image'] WHERE id = $1",
      [data.groupId],
    );
    const main = await sessionRepository.prepareTurn(canonicalInput(data, data.groupId, null));
    const holder = await database().connect();
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM conversation_sessions WHERE id = $1 FOR UPDATE", [main.id]);
    const registration = telegramGroupAdministrationRepository.registerGroup({
      familyId: data.familyId,
      messageMode: "addressed_only",
      requestedBy: data.ownerId,
      telegramChatId: "-100-rotation",
      title: "Rotation target",
      toolAllowlist: ["web_search"],
      type: "external",
    });

    try {
      await waitForLockWaiter("UPDATE conversation_sessions");
      await holder.query("SET LOCAL lock_timeout = '500ms'");
      await expect(
        holder.query("SELECT 1 FROM telegram_groups WHERE id = $1 FOR KEY SHARE", [data.groupId]),
      ).resolves.toMatchObject({ rowCount: 1 });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
    await expect(registration).resolves.toEqual({ groupId: data.groupId });
    const state = await database().query<{ requested: boolean }>(
      "SELECT rotation_requested_at IS NOT NULL AS requested FROM conversation_sessions WHERE id = $1",
      [main.id],
    );
    expect(state.rows[0]?.requested).toBe(true);
  });

  // Repeat review, 4 December 2026: without the rotation lock the registration's rotation missed
  // the first session of another topic, created at the same moment by a turn with a photo.
  it("serializes a registration that drops the image right with a topic's first preparation", async () => {
    const data = await fixture();
    await database().query(
      "UPDATE telegram_groups SET tool_allowlist = ARRAY['inspect_workspace_image'] WHERE id = $1",
      [data.groupId],
    );
    await sessionRepository.prepareTurn(canonicalInput(data, data.groupId, null));
    const lockClient = await database().connect();
    await lockClient.query("BEGIN");
    await lockClient.query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))", [
      data.groupId,
      SESSION_GROUP_ROTATION_LOCK_HASH_SEED,
    ]);
    let preparation: ReturnType<typeof sessionRepository.prepareTurn> | undefined;
    let registration: Promise<{ groupId: string }> | undefined;
    try {
      // The topic's preparation queues for the rotation lock first, the registration after it.
      preparation = sessionRepository.prepareTurn(canonicalInput(data, data.groupId, 88));
      await waitForLockWaiter("pg_advisory_xact_lock", 1);
      registration = telegramGroupAdministrationRepository.registerGroup({
        familyId: data.familyId,
        messageMode: "addressed_only",
        requestedBy: data.ownerId,
        telegramChatId: "-100-rotation",
        title: "Rotation target",
        toolAllowlist: ["web_search"],
        type: "external",
      });
      await waitForLockWaiter("pg_advisory_xact_lock", 2);
    } finally {
      await lockClient.query("ROLLBACK");
      lockClient.release();
    }
    const topic = await preparation;
    await registration;

    const state = await database().query<{ requested: boolean }>(
      "SELECT rotation_requested_at IS NOT NULL AS requested FROM conversation_sessions WHERE id = $1",
      [topic.id],
    );
    expect(state.rows[0]?.requested).toBe(true);
  });

  it("serializes owner rotation with a concurrent canonical preparation", async () => {
    const data = await fixture();
    const mainInput = canonicalInput(data, data.groupId, null);
    const main = await sessionRepository.prepareTurn(mainInput);
    const lockClient = await database().connect();
    await lockClient.query("BEGIN");
    await lockClient.query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))", [
      data.groupId,
      SESSION_GROUP_ROTATION_LOCK_HASH_SEED,
    ]);

    let preparationSettled = false;
    let rotationSettled = false;
    const preparation = sessionRepository
      .prepareTurn({
        ...mainInput,
        now: new Date("2026-08-04T08:00:30.000Z"),
      })
      .finally(() => {
        preparationSettled = true;
      });
    const rotation = telegramGroupAdministrationRepository
      .requestGroupSessionRotation({
        familyId: data.familyId,
        requestedBy: data.ownerId,
        telegramChatId: "-100-rotation",
      })
      .finally(() => {
        rotationSettled = true;
      });

    try {
      // Both operations must wait behind the same cross-process group boundary.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(preparationSettled).toBe(false);
      expect(rotationSettled).toBe(false);
    } finally {
      await lockClient.query("ROLLBACK");
      lockClient.release();
    }

    const [concurrentTurn] = await Promise.all([preparation, rotation]);
    const followingTurn = await sessionRepository.prepareTurn({
      ...mainInput,
      now: new Date("2026-08-04T08:01:00.000Z"),
    });
    expect(concurrentTurn.rotated || followingTurn.rotated).toBe(true);
    expect(Math.max(concurrentTurn.generation, followingTurn.generation)).toBe(main.generation + 1);
  });

  it("treats a registered group without an active conversation as already fresh", async () => {
    const data = await fixture();

    await expect(
      telegramGroupAdministrationRepository.requestGroupSessionRotation({
        familyId: data.familyId,
        requestedBy: data.ownerId,
        telegramChatId: "-100-other",
      }),
    ).resolves.toEqual({
      groupId: data.otherGroupId,
      requestedCanonicalSessions: 0,
    });
  });

  it("rejects an unknown group without crossing the current family boundary", async () => {
    const data = await fixture();

    await expect(
      telegramGroupAdministrationRepository.requestGroupSessionRotation({
        familyId: data.familyId,
        requestedBy: data.ownerId,
        telegramChatId: "-100-missing",
      }),
    ).rejects.toThrowError(/AGENT_GROUP_NOT_FOUND/);
  });

  it("rejects a stale owner snapshot before changing any session", async () => {
    const data = await fixture();
    const main = await sessionRepository.prepareTurn(canonicalInput(data, data.groupId, null));
    await database().query("DELETE FROM family_memberships WHERE family_id = $1 AND user_id = $2", [
      data.familyId,
      data.ownerId,
    ]);

    await expect(
      telegramGroupAdministrationRepository.requestGroupSessionRotation({
        familyId: data.familyId,
        requestedBy: data.ownerId,
        telegramChatId: "-100-rotation",
      }),
    ).rejects.toThrowError(/AGENT_OWNER_REQUIRED/);
    const session = await database().query<{ rotation_requested: boolean }>(
      `SELECT rotation_requested_at IS NOT NULL AS rotation_requested
         FROM conversation_sessions
        WHERE id = $1`,
      [main.id],
    );
    expect(session.rows[0]?.rotation_requested).toBe(false);
  });
});
