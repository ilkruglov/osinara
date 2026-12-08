/**
 * PostgreSQL reminder lifecycle integration tests.
 *
 * Constructs covered:
 * - Scoped settings and author-or-owner reminder mutations.
 * - Quiet-hour deferral, durable leases, recurrence, and ambiguous-delivery recovery.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../database.js";
import { waitForLockWaiters } from "../database-lock.integration-fixtures.js";
import { reminderDispatchRepository } from "./reminder-dispatch-repository.js";
import { reminderRepository } from "./reminder-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

interface Fixture {
  familyId: string;
  groupId: string;
  memberId: string;
  ownerId: string;
}

async function createFixture(): Promise<Fixture> {
  const family = await database().query<{ id: string }>(
    "INSERT INTO families (name) VALUES ('Напоминания') RETURNING id",
  );
  const users = await database().query<{ id: string; telegram_user_id: string }>(
    `INSERT INTO users (telegram_user_id, display_name)
     VALUES ('reminder-owner', 'Владелец'), ('reminder-member', 'Участник')
     RETURNING id, telegram_user_id`,
  );
  const ownerId = users.rows.find((row) => row.telegram_user_id === "reminder-owner")!.id;
  const memberId = users.rows.find((row) => row.telegram_user_id === "reminder-member")!.id;
  await database().query(
    `INSERT INTO family_memberships (family_id, user_id, role)
     VALUES ($1, $2, 'owner'), ($1, $3, 'member')`,
    [family.rows[0]!.id, ownerId, memberId],
  );
  const group = await database().query<{ id: string }>(
    `INSERT INTO telegram_groups
       (family_id, telegram_chat_id, title, type, message_mode)
     VALUES ($1, '-100-reminders', 'Семья', 'family_private', 'addressed_only')
     RETURNING id`,
    [family.rows[0]!.id],
  );
  return { familyId: family.rows[0]!.id, groupId: group.rows[0]!.id, memberId, ownerId };
}

function privateAuth(fixture: Fixture, user: "member" | "owner") {
  const owner = user === "owner";
  return {
    familyId: fixture.familyId,
    forumTopicId: null,
    groupId: null,
    groupType: null,
    messageThreadId: null,
    role: owner ? ("owner" as const) : ("member" as const),
    telegramChatId: owner ? "reminder-owner" : "reminder-member",
    telegramChatType: "private" as const,
    userId: owner ? fixture.ownerId : fixture.memberId,
  };
}

function familyAuth(fixture: Fixture, user: "member" | "owner") {
  const base = privateAuth(fixture, user);
  return {
    ...base,
    groupId: fixture.groupId,
    forumTopicId: "77",
    groupType: "family_private" as const,
    messageThreadId: "77",
    telegramChatId: "-100-reminders",
    telegramChatType: "supergroup" as const,
  };
}

describeWithDatabase("reminder repositories", () => {
  beforeEach(async () => {
    await database().query(
      "TRUNCATE reminders, user_notification_settings, telegram_groups, family_memberships, users, families CASCADE",
    );
  });
  afterAll(async () => closeDatabase());

  it("requires explicit valid notification settings before creating a personal reminder", async () => {
    const fixture = await createFixture();
    const auth = privateAuth(fixture, "member");

    await expect(
      reminderRepository.create(auth, {
        content: "Позвонить врачу",
        firstRunAt: new Date("2026-07-13T06:00:00.000Z"),
        operationKey: "personal-without-settings",
        recurrence: null,
        scope: "personal",
        timezone: "Europe/Moscow",
      }),
    ).rejects.toThrowError(/AGENT_NOTIFICATION_SETTINGS_REQUIRED/);
    await expect(
      reminderRepository.configureNotifications(auth, {
        quietEnd: "07:00",
        quietStart: "23:00",
        timezone: "Not/A-Timezone",
      }),
    ).rejects.toThrowError(/AGENT_TIMEZONE_INVALID/);

    await reminderRepository.configureNotifications(auth, {
      quietEnd: "07:00",
      quietStart: "23:00",
      timezone: "Europe/Moscow",
    });
    const reminder = await reminderRepository.create(auth, {
      content: "Позвонить врачу",
      firstRunAt: new Date("2026-07-13T06:00:00.000Z"),
      operationKey: "personal-created",
      recurrence: null,
      scope: "personal",
      timezone: "Europe/Moscow",
    });

    expect(reminder).toMatchObject({
      content: "Позвонить врачу",
      scope: "personal",
      status: "active",
    });
    await expect(reminderRepository.list(auth, { limit: 100 })).resolves.toEqual({
      items: [reminder],
      nextCursor: null,
    });
  });

  it("keeps a personal reminder out of the family group's list and mutations", async () => {
    const fixture = await createFixture();
    const auth = privateAuth(fixture, "member");
    await reminderRepository.configureNotifications(auth, {
      quietEnd: "07:00",
      quietStart: "23:00",
      timezone: "Europe/Moscow",
    });
    const personal = await reminderRepository.create(auth, {
      content: "Купить подарок жене втайне",
      firstRunAt: new Date("2026-07-13T06:00:00.000Z"),
      operationKey: "personal-secret",
      recurrence: null,
      scope: "personal",
      timezone: "Europe/Moscow",
    });
    const family = await reminderRepository.create(familyAuth(fixture, "member"), {
      content: "Вынести мусор",
      firstRunAt: new Date("2026-07-13T07:00:00.000Z"),
      operationKey: "family-chore",
      recurrence: null,
      scope: "family",
      timezone: "Europe/Moscow",
    });

    // The same member asked from the family group: private text must not enter the shared context.
    await expect(
      reminderRepository.list(familyAuth(fixture, "member"), { limit: 100 }),
    ).resolves.toEqual({ items: [family], nextCursor: null });
    await expect(
      reminderRepository.update(familyAuth(fixture, "member"), personal.id, {
        content: "изменено из группы",
        operationKey: "personal-from-group",
      }),
    ).rejects.toThrowError(/AGENT_REMINDER_NOT_FOUND/);
    await expect(
      reminderRepository.delete(familyAuth(fixture, "member"), personal.id, "delete-from-group"),
    ).rejects.toThrowError(/AGENT_REMINDER_NOT_FOUND/);
    // The private chat still sees both areas.
    await expect(reminderRepository.list(auth, { limit: 100 })).resolves.toMatchObject({
      items: [family, personal],
    });
  });

  it("allows a family reminder to be changed only by its author or current owner", async () => {
    const fixture = await createFixture();
    const member = familyAuth(fixture, "member");
    const owner = familyAuth(fixture, "owner");
    await reminderRepository.configureNotifications(privateAuth(fixture, "member"), {
      quietEnd: null,
      quietStart: null,
      timezone: "Europe/Moscow",
    });
    const reminder = await reminderRepository.create(member, {
      content: "Собрать документы",
      firstRunAt: new Date("2026-07-13T06:00:00.000Z"),
      operationKey: "family-created",
      recurrence: { interval: 1, unit: "weekly" },
      scope: "family",
      timezone: "Europe/Moscow",
    });

    await expect(
      reminderRepository.update(owner, reminder.id, {
        content: "Собрать семейные документы",
        enabled: true,
        operationKey: "family-owner-update",
      }),
    ).resolves.toMatchObject({ content: "Собрать семейные документы" });
    await expect(
      reminderRepository.delete(member, reminder.id, "family-author-delete"),
    ).resolves.toBe(true);
  });

  it("replays an approved recurrence removal without a second mutation", async () => {
    const fixture = await createFixture();
    const auth = privateAuth(fixture, "member");
    await reminderRepository.configureNotifications(auth, {
      quietEnd: null,
      quietStart: null,
      timezone: "Europe/Moscow",
    });
    const reminder = await reminderRepository.create(auth, {
      content: "Позвонить врачу",
      firstRunAt: new Date("2026-08-18T07:00:00.000Z"),
      operationKey: "recurrence-created",
      recurrence: { interval: 1, unit: "daily" },
      scope: "personal",
      timezone: "Europe/Moscow",
    });
    const update = { operationKey: "recurrence-removed", recurrence: null } as const;

    const first = await reminderRepository.update(auth, reminder.id, update);
    const replay = await reminderRepository.update(auth, reminder.id, update);

    expect(first.recurrence).toBeNull();
    expect(replay).toEqual(first);
    const audits = await database().query<{ count: string }>(
      `SELECT count(*)::text AS count FROM audit_events
        WHERE event_type = 'reminder.updated' AND subject_id = $1`,
      [reminder.id],
    );
    expect(audits.rows[0]?.count).toBe("1");
  });

  it("defers a due reminder through quiet hours and completes a one-time delivery", async () => {
    const fixture = await createFixture();
    const auth = privateAuth(fixture, "member");
    await reminderRepository.configureNotifications(auth, {
      quietEnd: "07:00",
      quietStart: "23:00",
      timezone: "Europe/Moscow",
    });
    const reminder = await reminderRepository.create(auth, {
      content: "Проверить дверь",
      firstRunAt: new Date("2026-07-12T20:30:00.000Z"),
      operationKey: "quiet-created",
      recurrence: null,
      scope: "personal",
      timezone: "Europe/Moscow",
    });

    await expect(
      reminderDispatchRepository.claimDue({
        leaseMilliseconds: 300_000,
        limit: 10,
        now: new Date("2026-07-12T20:31:00.000Z"),
      }),
    ).resolves.toEqual([]);
    const [claimed] = await reminderDispatchRepository.claimDue({
      leaseMilliseconds: 300_000,
      limit: 10,
      now: new Date("2026-07-13T04:00:00.000Z"),
    });
    expect(claimed).toMatchObject({
      delayed: true,
      id: reminder.id,
      telegramChatId: "reminder-member",
    });

    await reminderDispatchRepository.markDispatchStarted(claimed!.id, claimed!.leaseToken);
    await reminderDispatchRepository.complete(claimed!, new Date("2026-07-13T04:00:01.000Z"), {
      messageId: "601",
      text: "Напоминание:\n\nПроверить дверь",
    });
    await expect(reminderRepository.list(auth, { limit: 100 })).resolves.toMatchObject({
      items: [expect.objectContaining({ id: reminder.id, status: "completed" })],
      nextCursor: null,
    });
  });

  it("advances recurring wall-clock time across DST and skips missed occurrences", async () => {
    const fixture = await createFixture();
    const auth = privateAuth(fixture, "member");
    await reminderRepository.configureNotifications(auth, {
      quietEnd: null,
      quietStart: null,
      timezone: "Europe/Berlin",
    });
    const reminder = await reminderRepository.create(auth, {
      content: "Утреннее лекарство",
      firstRunAt: new Date("2026-03-28T08:00:00.000Z"),
      operationKey: "dst-created",
      recurrence: { interval: 1, unit: "daily" },
      scope: "personal",
      timezone: "Europe/Berlin",
    });
    const [claimed] = await reminderDispatchRepository.claimDue({
      leaseMilliseconds: 300_000,
      limit: 1,
      now: new Date("2026-03-28T08:00:00.000Z"),
    });
    await reminderDispatchRepository.markDispatchStarted(claimed!.id, claimed!.leaseToken);
    await reminderDispatchRepository.complete(claimed!, new Date("2026-03-28T08:01:00.000Z"), {
      messageId: "602",
      text: "Напоминание:\n\nУтреннее лекарство",
    });

    const {
      items: [stored],
    } = await reminderRepository.list(auth, { limit: 100 });
    expect(stored).toMatchObject({
      id: reminder.id,
      nextRunAt: "2026-03-29T07:00:00.000Z",
      status: "active",
    });
  });

  it("does not retry an expired lease after Telegram dispatch may have started", async () => {
    const fixture = await createFixture();
    const auth = privateAuth(fixture, "member");
    await reminderRepository.configureNotifications(auth, {
      quietEnd: null,
      quietStart: null,
      timezone: "UTC",
    });
    await reminderRepository.create(auth, {
      content: "Не продублировать",
      firstRunAt: new Date("2026-07-12T10:00:00.000Z"),
      operationKey: "ambiguous-created",
      recurrence: null,
      scope: "personal",
      timezone: "UTC",
    });
    const [claimed] = await reminderDispatchRepository.claimDue({
      leaseMilliseconds: 1_000,
      limit: 1,
      now: new Date("2026-07-12T10:00:00.000Z"),
    });
    await reminderDispatchRepository.markDispatchStarted(claimed!.id, claimed!.leaseToken);

    await expect(
      reminderDispatchRepository.claimDue({
        leaseMilliseconds: 1_000,
        limit: 1,
        now: new Date("2026-07-12T10:00:02.000Z"),
      }),
    ).resolves.toEqual([]);
    await expect(reminderRepository.list(auth, { limit: 100 })).resolves.toMatchObject({
      items: [
        expect.objectContaining({
          lastErrorCode: "AGENT_REMINDER_DELIVERY_AMBIGUOUS",
          status: "failed",
        }),
      ],
      nextCursor: null,
    });
  });

  it("does not start a claimed reminder of a person removed from the family meanwhile", async () => {
    const fixture = await createFixture();
    const auth = privateAuth(fixture, "member");
    await reminderRepository.configureNotifications(auth, {
      quietEnd: null,
      quietStart: null,
      timezone: "UTC",
    });
    await reminderRepository.create(auth, {
      content: "Уже не для этой семьи",
      firstRunAt: new Date("2026-07-12T10:00:00.000Z"),
      operationKey: "removed-member",
      recurrence: null,
      scope: "personal",
      timezone: "UTC",
    });
    const [claimed] = await reminderDispatchRepository.claimDue({
      leaseMilliseconds: 60_000,
      limit: 1,
      now: new Date("2026-07-12T10:00:00.000Z"),
    });
    // Removed between the claim and the start of the send (plan 2026-12-08-product-fixes).
    await database().query("DELETE FROM family_memberships WHERE user_id = $1", [fixture.memberId]);

    await expect(
      reminderDispatchRepository.markDispatchStarted(claimed!.id, claimed!.leaseToken),
    ).rejects.toMatchObject({ code: "AGENT_REMINDER_DESTINATION_REVOKED" });
    const started = await database().query<{ started: boolean }>(
      "SELECT dispatch_started_at IS NOT NULL AS started FROM reminders WHERE id = $1",
      [claimed!.id],
    );
    expect(started.rows[0]!.started).toBe(false);
  });

  it("does not start a send under a lease another worker took meanwhile", async () => {
    const fixture = await createFixture();
    const auth = privateAuth(fixture, "member");
    await reminderRepository.configureNotifications(auth, {
      quietEnd: null,
      quietStart: null,
      timezone: "UTC",
    });
    await reminderRepository.create(auth, {
      content: "Только одна отправка",
      firstRunAt: new Date("2026-07-12T10:00:00.000Z"),
      operationKey: "lease-race",
      recurrence: null,
      scope: "personal",
      timezone: "UTC",
    });
    const [claimed] = await reminderDispatchRepository.claimDue({
      leaseMilliseconds: 60_000,
      limit: 1,
      now: new Date("2026-07-12T10:00:00.000Z"),
    });
    // Another worker re-leases the row in a transaction still open when the old start runs.
    const other = await database().connect();
    try {
      await other.query("BEGIN");
      await other.query("UPDATE reminders SET lease_token = gen_random_uuid() WHERE id = $1", [
        claimed!.id,
      ]);
      const start = reminderDispatchRepository.markDispatchStarted(
        claimed!.id,
        claimed!.leaseToken,
      );
      // The old start really waits on the re-leased row before the other worker commits.
      try {
        await waitForLockWaiters(1);
      } catch (error) {
        // No row lock may outlive the test: the next one truncates the table.
        await other.query("ROLLBACK");
        await start.catch(() => undefined);
        throw error;
      }
      await other.query("COMMIT");

      await expect(start).rejects.toMatchObject({ code: "AGENT_REMINDER_LEASE_STALE" });
    } finally {
      other.release();
    }
    const started = await database().query<{ started: boolean }>(
      "SELECT dispatch_started_at IS NOT NULL AS started FROM reminders WHERE id = $1",
      [claimed!.id],
    );
    expect(started.rows[0]!.started).toBe(false);
  });

  it("paginates more than 100 active reminders without duplicates or skipped timestamp ties", async () => {
    const fixture = await createFixture();
    const auth = privateAuth(fixture, "member");
    const inserted = await database().query<{ id: string }>(
      `INSERT INTO reminders
         (family_id, owner_user_id, author_user_id, scope, content, timezone, telegram_chat_id,
          recurrence_anchor_local, due_at, available_at, created_at)
       SELECT $1, $2, $2, 'personal', 'Напоминание ' || item, 'UTC', 'reminder-member',
              timestamp '2026-01-01 00:00:00', timestamptz '2026-01-01 00:00:00+00',
              timestamptz '2026-01-01 00:00:00+00',
              timestamptz '2026-02-01 00:00:00+00'
         FROM generate_series(1, 102) AS item
       RETURNING id`,
      [fixture.familyId, fixture.memberId],
    );

    const first = await reminderRepository.list(auth, { limit: 100 });
    const second = await reminderRepository.list(auth, { cursor: first.nextCursor!, limit: 100 });
    const ids = [...first.items, ...second.items].map((item) => item.id);

    expect(first.nextCursor).not.toBeNull();
    expect(second.nextCursor).toBeNull();
    expect(ids).toHaveLength(102);
    expect(new Set(ids)).toHaveLength(102);
    expect(new Set(ids)).toEqual(new Set(inserted.rows.map((row) => row.id)));
    await expect(
      reminderRepository.list(auth, { cursor: "invalid", limit: 100 }),
    ).rejects.toMatchObject({ code: "AGENT_REMINDER_CURSOR_INVALID" });
  });
});
