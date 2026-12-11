/**
 * PostgreSQL follow-up window integration tests (plan 2026-12-08-product-fixes).
 *
 * Constructs covered:
 * - `telegramFollowUpWindowRepository.answeredRecently`: true only for the person Mia's journaled
 *   answer replied to, in the same topic, within five minutes of that answer by the message's own
 *   date, and only for a message journaled after the answer.
 * - The limit of answers in a row: after three answered messages marked `follow_up` since the
 *   person's last `addressed` one the window stays closed, however slowly they came; an answer of
 *   several deliveries counts once, a follow-up Mia kept silent on counts as nothing, and an
 *   addressed message opens it again even when she did not answer it.
 */
import type { TelegramMessage } from "eve/channels/telegram";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "./database.js";
import { recordTelegramAgentResponse } from "./telegram-agent-timeline-repository.js";
import {
  type TelegramTurnAddress,
  telegramFollowUpWindowRepository,
} from "./telegram-follow-up-window.js";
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

  describe("the limit of answers in a row", () => {
    let groupId = "";
    let id = 0;
    let seconds = 0;
    beforeEach(async () => {
      groupId = await registeredGroup();
      id = 0;
      seconds = 0;
    });
    interface Exchange {
      /** Seconds from the message to each of Mia's deliveries; none is a silent turn. */
      deliveredAfter?: number[];
      from?: "anna" | "boris";
      gap?: number;
      threadId?: number;
    }
    /** The person's message, marked as the handler marks it, and Mia's deliveries in answer. */
    async function exchange(address: TelegramTurnAddress, input: Exchange = {}) {
      const said = await recordVerifiedHumanTelegramMessage(
        groupId,
        message({
          from: input.from ?? "anna",
          id: String((id += 1)),
          seconds: (seconds += input.gap ?? 20),
          ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
        }),
      );
      await telegramFollowUpWindowRepository.markTurn({ address, entryId: said.entryId });
      for (const after of input.deliveredAfter ?? [10]) {
        await recordTelegramAgentResponse({
          applicationSessionId: null,
          contentText: "ответ Мии",
          deliveredAt: new Date((START + seconds + after) * 1_000),
          groupId,
          messageThreadId: input.threadId === undefined ? null : String(input.threadId),
          replyToEntryId: said.entryId,
          telegramMessageIds: [String((id += 1))],
        });
      }
    }
    /** The window for a message `after` seconds past the last one, not journaled yet. */
    const open = (input: { after?: number; threadId?: number; user?: string } = {}) =>
      telegramFollowUpWindowRepository.answeredRecently({
        at: new Date((START + seconds + (input.after ?? 15)) * 1_000),
        beforeSequence: null,
        groupId,
        messageThreadId: input.threadId === undefined ? null : String(input.threadId),
        telegramUserId: input.user ?? "101",
      });

    it("closes after three answered follow-ups and opens once the person addresses her", async () => {
      await exchange("addressed");
      await exchange("follow_up");
      await exchange("follow_up");
      await expect(open()).resolves.toBe(true);
      await exchange("follow_up");
      await expect(open()).resolves.toBe(false);
      await exchange("addressed");
      await expect(open()).resolves.toBe(true);
    });

    it("counts an answer of several deliveries once", async () => {
      await exchange("addressed");
      await exchange("follow_up", { deliveredAfter: [10, 11, 12] });
      await expect(open()).resolves.toBe(true);
      await exchange("follow_up", { deliveredAfter: [10, 11] });
      await expect(open()).resolves.toBe(true);
    });

    it("stays closed in a slow exchange whose first answer is long past", async () => {
      const slow = { deliveredAfter: [65], gap: 355 };
      await exchange("addressed", { deliveredAfter: [65] });
      // Each message comes 290 seconds after the last answer, each answer takes a minute: the first
      // of the three answers is over a quarter of an hour old when the last is still in the window.
      await exchange("follow_up", slow);
      await exchange("follow_up", slow);
      await exchange("follow_up", slow);
      await expect(open({ after: 345 })).resolves.toBe(false);
    });

    it("counts an answer delivered after the next message was sent", async () => {
      await exchange("addressed");
      await exchange("follow_up");
      await exchange("follow_up");
      // The fourth message left the phone before the third answer arrived and is handled after it.
      await exchange("follow_up", { deliveredAfter: [40] });
      const fourth = await recordVerifiedHumanTelegramMessage(
        groupId,
        message({ from: "anna", id: String((id += 1)), seconds: seconds + 20 }),
      );

      await expect(
        telegramFollowUpWindowRepository.answeredRecently({
          at: new Date((START + seconds + 20) * 1_000),
          beforeSequence: fourth.sequenceId,
          groupId,
          messageThreadId: null,
          telegramUserId: "101",
        }),
      ).resolves.toBe(false);
    });

    it("counts nothing for a follow-up she kept silent on, and resets on an unanswered address", async () => {
      await exchange("addressed");
      await exchange("follow_up");
      await exchange("follow_up", { deliveredAfter: [] });
      await exchange("follow_up");
      // Two answers so far: the silent turn in between is no answer.
      await expect(open()).resolves.toBe(true);
      await exchange("follow_up");
      await exchange("addressed", { deliveredAfter: [] });
      // The newest answer is still fresh, and the address after it started the count again.
      await expect(open()).resolves.toBe(true);
    });

    it("keeps the count through any number of silent turns between the answers", async () => {
      await exchange("addressed");
      await exchange("follow_up");
      for (let turn = 0; turn < 40; turn += 1) {
        await exchange("follow_up", { deliveredAfter: [], gap: 1 });
      }
      await exchange("follow_up");
      await exchange("follow_up");
      await expect(open()).resolves.toBe(false);
    });

    it("counts each person and each topic apart", async () => {
      // Each conversation starts with its own address and answer.
      await exchange("addressed");
      await exchange("addressed", { threadId: 7 });
      await exchange("addressed", { from: "boris" });
      for (let turn = 0; turn < 3; turn += 1) {
        await exchange("follow_up", { threadId: 7 });
        await exchange("follow_up", { from: "boris" });
      }
      // Three answers to her in topic 7 and three to Boris here close nothing for Anna here.
      await expect(open()).resolves.toBe(true);
      // An address in another topic, or by another person, restarts neither count.
      await exchange("addressed");
      await exchange("addressed", { from: "boris", threadId: 7 });

      await expect(open()).resolves.toBe(true);
      await expect(open({ threadId: 7 })).resolves.toBe(false);
      await expect(open({ user: "202" })).resolves.toBe(false);
    });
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
