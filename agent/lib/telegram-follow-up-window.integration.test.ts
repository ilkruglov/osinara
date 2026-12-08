/**
 * PostgreSQL follow-up window integration tests (plan 2026-12-08-product-fixes).
 *
 * Constructs covered:
 * - `telegramFollowUpWindowRepository.answeredRecently`: true only for the person Mia's journaled
 *   answer replied to, in the same topic, within five minutes of that answer by the message's own
 *   date, and only for a message journaled after the answer.
 */
import type { TelegramMessage } from "eve/channels/telegram";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "./database.js";
import { recordTelegramAgentResponse } from "./telegram-agent-timeline-repository.js";
import { telegramFollowUpWindowRepository } from "./telegram-follow-up-window.js";
import { telegramGroupAdministrationRepository } from "./telegram-group-administration-repository.js";
import { recordVerifiedHumanTelegramMessage } from "./telegram-group-journal.integration-fixtures.js";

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
const START = 1_700_000_000;

function message(input: {
  from: "anna" | "boris";
  id: string;
  seconds: number;
  threadId?: number;
}): TelegramMessage {
  const person =
    input.from === "anna"
      ? { firstName: "Анна", id: "101", isBot: false, username: "anna" }
      : { firstName: "Борис", id: "202", isBot: false, username: "boris" };
  return {
    attachments: [],
    caption: "",
    chat: { id: "-1001", title: "Группа", type: "supergroup" },
    from: person,
    messageId: input.id,
    ...(input.threadId === undefined ? {} : { messageThreadId: input.threadId }),
    raw: {
      date: START + input.seconds,
      ...(input.threadId === undefined
        ? {}
        : { is_topic_message: true, message_thread_id: input.threadId }),
    },
    text: "сообщение",
  };
}

async function registeredGroup(): Promise<string> {
  const family = await database().query<{ id: string }>(
    "INSERT INTO families (name) VALUES ('Семья окна') RETURNING id",
  );
  const owner = await database().query<{ id: string }>(
    "INSERT INTO users (telegram_user_id, display_name) VALUES ('owner-window', 'Владелец') RETURNING id",
  );
  await database().query(
    "INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')",
    [family.rows[0]!.id, owner.rows[0]!.id],
  );
  const group = await telegramGroupAdministrationRepository.registerGroup({
    familyId: family.rows[0]!.id,
    messageMode: "all",
    requestedBy: owner.rows[0]!.id,
    telegramChatId: "-1001",
    title: "Группа",
    toolAllowlist: [],
    type: "external",
  });
  return group.groupId;
}

describeWithDatabase("Telegram follow-up window", () => {
  beforeEach(async () => {
    await database().query(
      `TRUNCATE telegram_group_messages, telegram_groups, family_memberships, users, families CASCADE`,
    );
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it("opens for the answered person within five minutes of the answer, after it", async () => {
    const groupId = await registeredGroup();
    const question = await recordVerifiedHumanTelegramMessage(
      groupId,
      message({ from: "anna", id: "1", seconds: 0 }),
    );
    await recordTelegramAgentResponse({
      applicationSessionId: null,
      contentText: "ответ Мии",
      deliveredAt: new Date((START + 10) * 1_000),
      groupId,
      messageThreadId: null,
      replyToEntryId: question.entryId,
      telegramMessageIds: ["2"],
    });
    const later = await recordVerifiedHumanTelegramMessage(
      groupId,
      message({ from: "anna", id: "3", seconds: 250 }),
    );
    const window = (input: { at: number; before?: string; user?: string }) =>
      telegramFollowUpWindowRepository.answeredRecently({
        at: new Date((START + input.at) * 1_000),
        beforeSequence: input.before ?? later.sequenceId,
        groupId,
        messageThreadId: null,
        telegramUserId: input.user ?? "101",
      });

    await expect(window({ at: 250 })).resolves.toBe(true);
    await expect(window({ at: 10 + 5 * 60 + 1 })).resolves.toBe(false);
    await expect(window({ at: 250, user: "202" })).resolves.toBe(false);
    await expect(window({ at: 250, before: question.sequenceId })).resolves.toBe(false);
    // At the ingress the message is not journaled yet: only answers delivered by its date count.
    const atIngress = (at: number) =>
      telegramFollowUpWindowRepository.answeredRecently({
        at: new Date((START + at) * 1_000),
        beforeSequence: null,
        groupId,
        messageThreadId: null,
        telegramUserId: "101",
      });
    await expect(atIngress(250)).resolves.toBe(true);
    await expect(atIngress(5)).resolves.toBe(false);
  });

  it("stays closed in another topic of the same group", async () => {
    const groupId = await registeredGroup();
    const question = await recordVerifiedHumanTelegramMessage(
      groupId,
      message({ from: "anna", id: "1", seconds: 0, threadId: 7 }),
    );
    await recordTelegramAgentResponse({
      applicationSessionId: null,
      contentText: "ответ Мии",
      deliveredAt: new Date((START + 10) * 1_000),
      groupId,
      messageThreadId: "7",
      replyToEntryId: question.entryId,
      telegramMessageIds: ["2"],
    });
    const general = await recordVerifiedHumanTelegramMessage(
      groupId,
      message({ from: "anna", id: "3", seconds: 60 }),
    );
    const sameTopic = await recordVerifiedHumanTelegramMessage(
      groupId,
      message({ from: "anna", id: "4", seconds: 61, threadId: 7 }),
    );

    await expect(
      telegramFollowUpWindowRepository.answeredRecently({
        at: new Date((START + 60) * 1_000),
        beforeSequence: general.sequenceId,
        groupId,
        messageThreadId: null,
        telegramUserId: "101",
      }),
    ).resolves.toBe(false);
    await expect(
      telegramFollowUpWindowRepository.answeredRecently({
        at: new Date((START + 61) * 1_000),
        beforeSequence: sameTopic.sequenceId,
        groupId,
        messageThreadId: "7",
        telegramUserId: "101",
      }),
    ).resolves.toBe(true);
  });
});
