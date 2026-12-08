/**
 * PostgreSQL removal of a family member (plan 2026-12-08-product-fixes).
 *
 * Constructs covered:
 * - `familyMemberRepository.listMembers`: the family with roles and the date each joined.
 * - `removeMember`: only the current owner, never the owner, only the membership the list showed
 *   (a re-invited person is not removed by an old approval); the same operation replays its result;
 *   the person's data stays and comes back with a new membership; the person's unanswered approvals
 *   are closed and their parked group task fails; an audit row is written; their scheduled run that
 *   waited for a button fails too, so the schedule is no longer held as running.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { agentScheduleDispatchRepository } from "../agent-schedules/agent-schedule-dispatch-repository.js";
import { agentScheduleRepository } from "../agent-schedules/agent-schedule-repository.js";
import { closeDatabase, database } from "../database.js";
import { sessionRepository } from "../sessions/session-repository.js";
import { telegramGroupAdministrationRepository } from "../telegram-group-administration-repository.js";
import { telegramHitlApprovalRepository } from "../telegram-hitl/approval-repository.js";
import { familyMemberRepository } from "./family-member-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

async function family() {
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
  const annaId = await person("202", "Анна", "member");
  return { annaId, familyId, ownerId };
}

/** Listing the family checks its caller: the owner reads it. */
async function annaSince(familyId: string, ownerId: string): Promise<string> {
  const members = await familyMemberRepository.listMembers(familyId, ownerId);
  return members.find((member) => member.telegramUserId === "202")!.memberSince;
}

function removal(input: { familyId: string; ownerId: string; since: string; key?: string }) {
  return familyMemberRepository.removeMember({
    familyId: input.familyId,
    memberDisplayName: "Анна",
    memberSince: input.since,
    memberTelegramUserId: "202",
    operationKey: input.key ?? "call-remove-1",
    removedBy: input.ownerId,
  });
}

describeWithDatabase("family member removal", () => {
  beforeEach(async () => {
    await database().query(
      `TRUNCATE audit_events, telegram_hitl_approvals, conversation_session_routes,
         conversation_sessions, memory_items_all, telegram_groups, family_memberships, users,
         families CASCADE`,
    );
  });

  afterAll(async () => closeDatabase());

  it("lists the family only for its current owner", async () => {
    const { annaId, familyId } = await family();

    await expect(familyMemberRepository.listMembers(familyId, annaId)).rejects.toMatchObject({
      code: "AGENT_OWNER_REQUIRED",
    });
  });

  it("lists the family with roles and joining dates", async () => {
    const { familyId, ownerId } = await family();

    const members = await familyMemberRepository.listMembers(familyId, ownerId);

    expect(
      members.map(({ displayName, role, telegramUserId }) => [displayName, role, telegramUserId]),
    ).toEqual([
      ["Владелец", "owner", "101"],
      ["Анна", "member", "202"],
    ]);
    expect(Number.isNaN(Date.parse(members[1]!.memberSince))).toBe(false);
  });

  it("removes the membership, keeps the person's data and replays the same operation", async () => {
    const { annaId, familyId, ownerId } = await family();
    const since = await annaSince(familyId, ownerId);

    await expect(removal({ familyId, ownerId, since })).resolves.toEqual({
      closedApprovals: 0,
      displayName: "Анна",
      replayed: false,
      telegramUserId: "202",
    });
    await expect(removal({ familyId, ownerId, since })).resolves.toMatchObject({
      replayed: true,
      telegramUserId: "202",
    });

    const membership = await database().query(
      "SELECT 1 FROM family_memberships WHERE user_id = $1",
      [annaId],
    );
    const user = await database().query("SELECT 1 FROM users WHERE id = $1", [annaId]);
    const audit = await database().query<{ event_type: string }>(
      "SELECT event_type FROM audit_events WHERE subject_id = $1",
      [annaId],
    );
    expect(membership.rowCount).toBe(0);
    expect(user.rowCount).toBe(1);
    expect(audit.rows.map((row) => row.event_type)).toEqual(["family_member.removed"]);
  });

  it("does not remove a person who joined again after the list was read", async () => {
    const { annaId, familyId, ownerId } = await family();
    const oldSince = await annaSince(familyId, ownerId);
    await database().query("DELETE FROM family_memberships WHERE user_id = $1", [annaId]);
    await database().query(
      "INSERT INTO family_memberships (family_id, user_id, role, created_at) VALUES ($1, $2, 'member', now() + interval '1 minute')",
      [familyId, annaId],
    );

    await expect(
      removal({ familyId, key: "call-remove-old", ownerId, since: oldSince }),
    ).rejects.toMatchObject({ code: "AGENT_FAMILY_MEMBER_STALE" });
    await expect(annaSince(familyId, ownerId)).resolves.not.toBe(oldSince);
  });

  it("refuses the owner as a target and anyone but the owner as the remover", async () => {
    const { annaId, familyId, ownerId } = await family();
    const ownerSince = (await familyMemberRepository.listMembers(familyId, ownerId))[0]!
      .memberSince;

    await expect(
      familyMemberRepository.removeMember({
        familyId,
        memberDisplayName: "Владелец",
        memberSince: ownerSince,
        memberTelegramUserId: "101",
        operationKey: "call-remove-owner",
        removedBy: ownerId,
      }),
    ).rejects.toMatchObject({ code: "AGENT_FAMILY_MEMBER_OWNER" });
    await expect(
      removal({ familyId, ownerId: annaId, since: await annaSince(familyId, ownerId) }),
    ).rejects.toMatchObject({ code: "AGENT_OWNER_REQUIRED" });
  });

  it("closes the person's unanswered approval and fails their parked group task", async () => {
    const { annaId, familyId, ownerId } = await family();
    const group = await telegramGroupAdministrationRepository.registerGroup({
      familyId,
      messageMode: "addressed_only",
      requestedBy: ownerId,
      telegramChatId: "-1001",
      title: "Семья",
      toolAllowlist: [],
      type: "family_private",
    });
    const session = await sessionRepository.prepareTurn({
      baseContinuationToken: "-1001::",
      familyId,
      groupId: group.groupId,
      kind: "canonical",
      now: new Date(),
      scope: "family",
      telegramForumTopicId: null,
      userId: null,
    });
    await sessionRepository.bindEveSession(session.id, "wrun_member");
    await sessionRepository.parkSession({
      applicationSessionId: session.id,
      pendingRequestId: "request-member-1",
      requesterTelegramUserId: "202",
      requesterUserId: annaId,
    });
    await telegramHitlApprovalRepository.register({
      applicationSessionId: session.id,
      callbackData: ["eve:0", "eve:1"],
      callbackOptions: [
        { callbackData: "eve:0", label: "Да, подтвердить", optionId: "approve" },
        { callbackData: "eve:1", label: "Cancel", optionId: "cancel" },
      ],
      eveSessionId: "wrun_member",
      kind: "tool-approval",
      promptText: "Подтвердите действие.",
      requestId: "request-member-1",
      telegramChatId: "-1001",
      telegramChatType: "supergroup",
      telegramMessageId: "3001",
      telegramMessageThreadId: null,
      telegramUserId: "202",
      toolCallId: "call-member-1",
      toolInputHash: "c".repeat(64),
      toolName: "manage_memory",
    });

    await expect(
      removal({ familyId, ownerId, since: await annaSince(familyId, ownerId) }),
    ).resolves.toMatchObject({ closedApprovals: 1 });

    // Closed as no decision, so it is never evidence of an approval, and the task goes to cleanup.
    const approval = await database().query<{ consumed: boolean; timed_out: boolean }>(
      `SELECT consumed_at IS NOT NULL AS consumed, timed_out_at IS NOT NULL AS timed_out
       FROM telegram_hitl_approvals`,
    );
    const state = await database().query<{
      pending_operation: boolean;
      retired: boolean;
      task_state: string;
    }>(
      `SELECT pending_operation, task_state, retired_at IS NOT NULL AS retired
       FROM conversation_sessions WHERE id = $1`,
      [session.id],
    );
    expect(approval.rows[0]).toEqual({ consumed: true, timed_out: true });
    expect(state.rows[0]).toEqual({
      pending_operation: false,
      retired: true,
      task_state: "failed",
    });
  });

  it("fails the person's scheduled run that waited for a button, so the owner can delete it", async () => {
    const { annaId, familyId, ownerId } = await family();
    const group = await telegramGroupAdministrationRepository.registerGroup({
      familyId,
      messageMode: "addressed_only",
      requestedBy: ownerId,
      telegramChatId: "-1001",
      title: "Семья",
      toolAllowlist: [],
      type: "family_private",
    });
    const inGroup = (userId: string, telegramUserId: string, role: "member" | "owner") => ({
      familyId,
      forumTopicId: null,
      groupId: group.groupId,
      groupType: "family_private" as const,
      messageThreadId: null,
      role,
      telegramChatId: "-1001",
      telegramChatType: "supergroup" as const,
      telegramUserId,
      userId,
    });
    const schedule = await agentScheduleRepository.create(inGroup(annaId, "202", "member"), {
      firstRunAt: new Date("2026-12-09T09:00:00.000Z"),
      operationKey: "anna-schedule",
      recurrence: { kind: "once" },
      scenarioPrompt: "Спросить, заказать ли продукты.",
      scope: "family",
      timezone: "UTC",
      title: "Продукты",
      userRequest: "Спроси про продукты",
    });
    const [claimed] = await agentScheduleDispatchRepository.claimDue({
      leaseMilliseconds: 300_000,
      limit: 10,
      now: new Date("2026-12-09T09:00:01.000Z"),
    });
    const session = await sessionRepository.prepareTurn({
      baseContinuationToken: "-1001::schedule:anna",
      familyId,
      groupId: group.groupId,
      kind: "scheduled",
      now: new Date("2026-12-09T09:00:01.000Z"),
      scope: "family",
      telegramForumTopicId: null,
      userId: null,
    });
    await agentScheduleDispatchRepository.markDispatchStarted(claimed!, {
      applicationSessionId: session.id,
    });
    await agentScheduleDispatchRepository.markRunning(claimed!, {
      applicationSessionId: session.id,
      eveSessionId: "wrun_schedule",
    });
    await sessionRepository.bindEveSession(session.id, "wrun_schedule");
    await sessionRepository.parkSession({
      applicationSessionId: session.id,
      pendingRequestId: "request-schedule-1",
      requesterTelegramUserId: "202",
      requesterUserId: annaId,
    });
    await telegramHitlApprovalRepository.register({
      applicationSessionId: session.id,
      callbackData: ["eve:0", "eve:1"],
      callbackOptions: [
        { callbackData: "eve:0", label: "Да", optionId: "approve" },
        { callbackData: "eve:1", label: "Нет", optionId: "cancel" },
      ],
      eveSessionId: "wrun_schedule",
      kind: "tool-approval",
      promptText: "Заказать продукты?",
      requestId: "request-schedule-1",
      telegramChatId: "-1001",
      telegramChatType: "supergroup",
      telegramMessageId: "3002",
      telegramMessageThreadId: null,
      telegramUserId: "202",
      toolCallId: "call-schedule-1",
      toolInputHash: "d".repeat(64),
      toolName: "manage_shopping_list",
    });

    await expect(
      removal({ familyId, ownerId, since: await annaSince(familyId, ownerId) }),
    ).resolves.toMatchObject({ closedApprovals: 1 });

    const run = await database().query<{ error_code: string; status: string }>(
      "SELECT status, error_code FROM agent_schedule_runs WHERE schedule_id = $1",
      [schedule.id],
    );
    const state = await database().query<{ retired: boolean; task_state: string }>(
      `SELECT task_state, retired_at IS NOT NULL AS retired
       FROM conversation_sessions WHERE id = $1`,
      [session.id],
    );
    expect(run.rows).toEqual([
      { error_code: "AGENT_SCHEDULE_DESTINATION_REVOKED", status: "failed" },
    ]);
    expect(state.rows[0]).toEqual({ retired: true, task_state: "failed" });
    await expect(
      agentScheduleRepository.delete(inGroup(ownerId, "101", "owner"), schedule.id, "owner-delete"),
    ).resolves.toBe(true);
  });

  it("leaves the person's approval in another family's external group alone", async () => {
    const { annaId, familyId, ownerId } = await family();
    const other = await database().query<{ id: string }>(
      "INSERT INTO families (name) VALUES ('Другая семья') RETURNING id",
    );
    const otherOwner = await database().query<{ id: string }>(
      "INSERT INTO users (telegram_user_id, display_name) VALUES ('303', 'Чужой владелец') RETURNING id",
    );
    await database().query(
      "INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')",
      [other.rows[0]!.id, otherOwner.rows[0]!.id],
    );
    const external = await telegramGroupAdministrationRepository.registerGroup({
      familyId: other.rows[0]!.id,
      messageMode: "addressed_only",
      requestedBy: otherOwner.rows[0]!.id,
      telegramChatId: "-1009",
      title: "Внешняя",
      toolAllowlist: [],
      type: "external",
    });
    const session = await sessionRepository.prepareTurn({
      baseContinuationToken: "-1009::",
      familyId: other.rows[0]!.id,
      groupId: external.groupId,
      kind: "canonical",
      now: new Date(),
      scope: "group",
      telegramForumTopicId: null,
      userId: null,
    });
    await sessionRepository.bindEveSession(session.id, "wrun_guest");
    await sessionRepository.parkSession({
      applicationSessionId: session.id,
      pendingRequestId: "request-guest-1",
      requesterTelegramUserId: "202",
      requesterUserId: annaId,
    });
    await telegramHitlApprovalRepository.register({
      applicationSessionId: session.id,
      callbackData: ["eve:0", "eve:1"],
      callbackOptions: [
        { callbackData: "eve:0", label: "Да, подтвердить", optionId: "approve" },
        { callbackData: "eve:1", label: "Cancel", optionId: "cancel" },
      ],
      eveSessionId: "wrun_guest",
      kind: "tool-approval",
      promptText: "Подтвердите действие.",
      requestId: "request-guest-1",
      telegramChatId: "-1009",
      telegramChatType: "supergroup",
      telegramMessageId: "3009",
      telegramMessageThreadId: null,
      telegramUserId: "202",
      toolCallId: "call-guest-1",
      toolInputHash: "d".repeat(64),
      toolName: "remember",
    });

    await expect(
      removal({ familyId, ownerId, since: await annaSince(familyId, ownerId) }),
    ).resolves.toMatchObject({ closedApprovals: 0 });
    const approval = await database().query<{ consumed: boolean }>(
      "SELECT consumed_at IS NOT NULL AS consumed FROM telegram_hitl_approvals",
    );
    expect(approval.rows[0]!.consumed).toBe(false);
  });
});
