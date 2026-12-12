/**
 * PostgreSQL group join notices (plan 2026-12-08-product-fixes).
 *
 * Constructs covered:
 * - `groupJoinRepository.recordJoin`: a row only when a family member added the bot to a group not
 *   registered yet; a repeat keeps one row.
 * - `recordLeave`: the bot leaving deletes the row, so a later addition is told again.
 * - `claimUnsent`: each row once, with the family owner's Telegram id and who added the bot.
 * - `listPending`: the family's groups still waiting to be registered.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../database.js";
import { telegramGroupAdministrationRepository } from "../telegram-group-administration-repository.js";
import { groupJoinRepository } from "./group-join-repository.js";

const integrationTestsEnabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const integrationDatabaseUrl = process.env.DATABASE_URL;

// Database integration tests must never run against a non-test database.
if (integrationTestsEnabled) {
  if (!integrationDatabaseUrl) {
    throw new Error(
      "AGENT_TEST_DATABASE_CONFIG_MISSING: Для integration-тестов не задан DATABASE_URL",
    );
  }
  if (!new URL(integrationDatabaseUrl).pathname.slice(1).endsWith("_test")) {
    throw new Error(
      "AGENT_TEST_DATABASE_UNSAFE: Integration-тесты разрешены только для БД с суффиксом _test",
    );
  }
}

const describeWithDatabase = integrationTestsEnabled ? describe : describe.skip;

async function family(): Promise<{ familyId: string; ownerId: string }> {
  const created = await database().query<{ id: string }>(
    "INSERT INTO families (name) VALUES ('Семья') RETURNING id",
  );
  const familyId = created.rows[0]!.id;
  const person = async (telegramId: string, name: string, role: "member" | "owner") => {
    const user = await database().query<{ id: string }>(
      "INSERT INTO users (telegram_user_id, display_name) VALUES ($1, $2) RETURNING id",
      [telegramId, name],
    );
    await database().query(
      "INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, $3)",
      [familyId, user.rows[0]!.id, role],
    );
    return user.rows[0]!.id;
  };
  const ownerId = await person("101", "Владелец", "owner");
  await person("202", "Анна", "member");
  await database().query(
    "INSERT INTO users (telegram_user_id, display_name) VALUES ('303', 'Посторонний')",
  );
  return { familyId, ownerId };
}

const join = (
  addedByTelegramUserId: string,
  chatId = "-1001",
  joinedAt = new Date("2026-12-08T10:00:00Z"),
) =>
  groupJoinRepository.recordJoin({
    addedByTelegramUserId,
    chatId,
    joinedAt,
    title: "Новая группа",
  });

describeWithDatabase("group join notices", () => {
  beforeEach(async () => {
    await database().query(
      `TRUNCATE telegram_group_join_notices, telegram_groups, family_memberships, users, families CASCADE`,
    );
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it("tells the owner once about a group a family member added", async () => {
    const { familyId } = await family();

    await join("202");
    await join("202");

    await expect(groupJoinRepository.claimUnsent()).resolves.toEqual([
      {
        addedByName: "Анна",
        addedByOwner: false,
        ownerTelegramUserId: "101",
        telegramChatId: "-1001",
        title: "Новая группа",
      },
    ]);
    await expect(groupJoinRepository.claimUnsent()).resolves.toEqual([]);
    await expect(groupJoinRepository.listPending(familyId)).resolves.toEqual([
      { telegramChatId: "-1001", title: "Новая группа" },
    ]);
  });

  it("marks a group the owner added as the owner's own", async () => {
    await family();

    await join("101");

    await expect(groupJoinRepository.claimUnsent()).resolves.toMatchObject([
      { addedByOwner: true, ownerTelegramUserId: "101" },
    ]);
  });

  it("leaves no row for a stranger's group or a registered one", async () => {
    const { familyId, ownerId } = await family();
    await telegramGroupAdministrationRepository.registerGroup({
      familyId,
      messageMode: "addressed_only",
      requestedBy: ownerId,
      telegramChatId: "-1002",
      title: "Уже подключена",
      toolAllowlist: [],
      type: "family_private",
    });

    await join("303");
    await join("202", "-1002");

    await expect(groupJoinRepository.claimUnsent()).resolves.toEqual([]);
    await expect(groupJoinRepository.listPending(familyId)).resolves.toEqual([]);
  });

  it("forgets the group when the bot leaves, so a new addition is told again", async () => {
    await family();
    await join("202");
    await groupJoinRepository.claimUnsent();

    await groupJoinRepository.recordLeave("-1001", new Date("2026-12-08T10:05:00Z"));
    await join("202");

    await expect(groupJoinRepository.claimUnsent()).resolves.toHaveLength(1);
  });

  it("keeps the notice of a new addition when an older leave arrives after it", async () => {
    // Telegram delivers an unacknowledged update again: the leave of an earlier stay must not
    // erase the notice of the addition that followed it.
    await family();
    await join("202");

    await groupJoinRepository.recordLeave("-1001", new Date("2026-12-08T09:59:59Z"));

    await expect(groupJoinRepository.claimUnsent()).resolves.toHaveLength(1);
  });

  it("tells about a new addition whose earlier leave arrives only after it", async () => {
    // Joined, left, joined again; the leave is delivered last. The row of the first stay was
    // still there for the second join, and the late leave must not erase the new notice.
    await family();
    await join("202");
    await expect(groupJoinRepository.claimUnsent()).resolves.toHaveLength(1);

    await join("202", "-1001", new Date("2026-12-08T10:10:00Z"));
    await groupJoinRepository.recordLeave("-1001", new Date("2026-12-08T10:05:00Z"));

    await expect(groupJoinRepository.claimUnsent()).resolves.toHaveLength(1);
    // The same join delivered again changes nothing: it is told once.
    await join("202", "-1001", new Date("2026-12-08T10:10:00Z"));
    await expect(groupJoinRepository.claimUnsent()).resolves.toEqual([]);
  });

  it("stops listing a group once it is registered", async () => {
    const { familyId, ownerId } = await family();
    await join("202");
    await telegramGroupAdministrationRepository.registerGroup({
      familyId,
      messageMode: "addressed_only",
      requestedBy: ownerId,
      telegramChatId: "-1001",
      title: "Новая группа",
      toolAllowlist: [],
      type: "family_private",
    });

    await expect(groupJoinRepository.listPending(familyId)).resolves.toEqual([]);
    await expect(groupJoinRepository.claimUnsent()).resolves.toEqual([]);
  });

  it("keeps a notice unsent while the family has no owner to tell", async () => {
    const created = await database().query<{ id: string }>(
      "INSERT INTO families (name) VALUES ('Без владельца') RETURNING id",
    );
    const member = await database().query<{ id: string }>(
      "INSERT INTO users (telegram_user_id, display_name) VALUES ('202', 'Анна') RETURNING id",
    );
    await database().query(
      "INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'member')",
      [created.rows[0]!.id, member.rows[0]!.id],
    );
    await join("202");

    await expect(groupJoinRepository.claimUnsent()).resolves.toEqual([]);
    const row = await database().query<{ sent: boolean }>(
      "SELECT notified_at IS NOT NULL AS sent FROM telegram_group_join_notices",
    );
    expect(row.rows[0]!.sent).toBe(false);
  });
});
