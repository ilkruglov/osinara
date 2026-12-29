/**
 * Attachments an external group may not read, on the test database (plan
 * 2026-12-29-refused-media-note).
 *
 * Constructs covered:
 * - An album without the image right: every photo is queued as a note, and the album answering Mia
 *   is one series with one turn.
 * - No queued update and no journal row names the refused file, and no refused voice is transcribed.
 * - The refusal is decided once: the same update delivered again after the group got the right or
 *   became a family's, also when the first delivery died before queueing or is still under way,
 *   gives the note again; no conflict, no second row, no file.
 * - A group nobody connected keeps nothing of such a message.
 */
import { randomInt } from "node:crypto";

import {
  parseTelegramUpdate,
  type TelegramDrainContext,
  type TelegramUpdate,
  type TelegramVerifiedUpdateContext,
} from "eve/channels/telegram";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "./database.js";
import { createTelegramDurableIngress } from "./telegram-durable-ingress.js";
import { telegramGroupJournalRepository } from "./telegram-group-journal-repository.js";
import { telegramInboundActor } from "./telegram-inbound-actor.js";
import { telegramIngressRepository } from "./telegram-ingress-repository.js";
import { readTelegramSeriesMarker } from "./telegram-message-series.js";
import { describeRefusedMedia } from "./telegram-refused-media.js";
import { createTelegramMessageHandler } from "./telegram-on-message.js";
import { repositories, telegramContext } from "./telegram-on-message.test-fixtures.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const databaseUrl = process.env.DATABASE_URL;
// The queue tables are truncated between tests.
if (enabled && databaseUrl && !new URL(databaseUrl).pathname.endsWith("_test")) {
  throw new Error(
    "AGENT_TEST_DATABASE_UNSAFE: Integration-тесты разрешены только для БД с суффиксом _test",
  );
}
const describeWithDatabase = enabled && databaseUrl ? describe : describe.skip;

async function externalGroup(): Promise<{ chatId: number; groupId: string }> {
  // Unique per run: groups are not truncated between runs.
  const chatId = -randomInt(1_000_000_000, 9_000_000_000);
  const family = await database().query<{ id: string }>(
    "INSERT INTO families (name) VALUES ('Вложения без права') RETURNING id",
  );
  const group = await database().query<{ id: string }>(
    `INSERT INTO telegram_groups (family_id, telegram_chat_id, title, type, message_mode, tool_allowlist)
     VALUES ($1, $2, 'Чат', 'external', 'all', '{}') RETURNING id`,
    [family.rows[0]!.id, String(chatId)],
  );
  return { chatId, groupId: group.rows[0]!.id };
}

function update(chatId: number, id: number, content: Record<string, unknown>) {
  return {
    message: {
      chat: { id: chatId, title: "Чат", type: "supergroup" },
      date: 1_798_545_279,
      from: { first_name: "Пух", id: 101, is_bot: false },
      message_id: id,
      ...content,
    },
    update_id: id,
  };
}

function externalRepositories(telegramChatId: string) {
  const repository = repositories();
  repository.telegram.findGroup.mockResolvedValue({
    familyId: "family-1",
    groupId: "group-1",
    messageMode: "addressed_only",
    telegramChatId,
    toolAllowlist: [],
    type: "external",
  });
  return repository;
}

/** The production gate and queue; a turn ends at once and its series role is recorded. */
function ingress(afterDecision?: () => Promise<void>) {
  const turns: { role: string; started: boolean; update: TelegramUpdate }[] = [];
  const tasks: Promise<unknown>[] = [];
  const handle = createTelegramDurableIngress({
    acceptMedia: async (message, updateId, mediaKind, describable) => {
      const decision = await telegramIngressRepository.acceptMedia({
        chatId: message.chat.id,
        chatType: message.chat.type,
        describable,
        mediaKind,
        updateId,
      });
      await afterDecision?.();
      return decision;
    },
    // Any voice that still names a file would be transcribed here, and that fails the test.
    authorizeVoice: async () => true,
    botUsername: "osinara_bot",
    handleSoftwareUpdateCallback: async () => false,
    leaseMilliseconds: 60_000,
    privateBurst: { maxWaitMilliseconds: 5_000, quietMilliseconds: 300 },
    repository: telegramIngressRepository,
    transcribeVoice: async () => {
      throw new Error("AGENT_TEST_REFUSED_VOICE_TRANSCRIBED");
    },
  });
  const context = {
    dispatch: async (dispatched: TelegramUpdate) => {
      if (dispatched.kind !== "message") throw new Error("AGENT_TEST_TELEGRAM_UPDATE_INVALID");
      const role = readTelegramSeriesMarker(dispatched.message.raw)?.role ?? "alone";
      // The real handler over repository doubles: a message it answers with nothing is no turn.
      const result = await createTelegramMessageHandler(
        externalRepositories(dispatched.message.chat.id),
      )(telegramContext().context, dispatched.message);
      turns.push({ role, started: result !== null, update: dispatched });
      if (result === null) return undefined;
      return {
        getEventStream: async () =>
          new ReadableStream({
            start: (controller) => controller.enqueue({ type: "session.waiting" }),
          }),
        id: `session-${dispatched.message.messageId}`,
      };
    },
    waitUntil: (task: Promise<unknown>) => tasks.push(task),
  };
  const deliver = async (raw: ReturnType<typeof update>) => {
    const response = await handle({
      ...context,
      raw,
      update: parseTelegramUpdate(raw),
    } as unknown as TelegramVerifiedUpdateContext);
    expect(response.status).toBe(200);
  };
  /** Messages that waited behind a busy turn: all are in the queue when it is drained. */
  const drainWaiting = async (raws: ReturnType<typeof update>[]) => {
    for (const raw of raws) {
      await telegramIngressRepository.enqueue({
        continuationKey: `telegram:${raw.message.chat.id}`,
        payload: describeRefusedMedia(raw) ?? raw,
        updateId: String(raw.update_id),
      });
    }
    await handle.drain(context as unknown as TelegramDrainContext);
    await Promise.all(tasks);
  };
  return { deliver, drainWaiting, settled: () => Promise.all(tasks), turns };
}

describeWithDatabase("attachments an external group may not read", () => {
  beforeEach(async () => {
    await database().query(
      `TRUNCATE eve_session_event_cursors, telegram_ingress_ignored_updates,
         telegram_ingress_updates, telegram_ingress_continuation_aliases,
         telegram_ingress_queues CASCADE`,
    );
  });

  afterAll(closeDatabase);

  it("answers a wordless album once and keeps no file of it anywhere", async () => {
    const { chatId, groupId } = await externalGroup();
    const { deliver, settled, turns } = ingress();
    const base = randomInt(10_000, 1_000_000_000);
    const reply_to_message = {
      chat: { id: chatId, type: "supergroup" },
      date: 1_798_545_000,
      from: { first_name: "Мия", id: 5, is_bot: true, username: "osinara_bot" },
      message_id: 1,
      text: "покажи фото",
    };
    const album = [
      { photo: [{ file_id: "secret-0", file_unique_id: "u0", height: 1, width: 1 }] },
      { video: { duration: 7, file_id: "secret-1", file_unique_id: "u1", height: 1, width: 1 } },
      { photo: [{ file_id: "secret-2", file_unique_id: "u2", height: 1, width: 1 }] },
    ];
    for (const [index, content] of album.entries()) {
      await deliver(
        update(chatId, base + index, { media_group_id: "album-1", reply_to_message, ...content }),
      );
    }
    await settled();

    expect(turns.map(({ role, started }) => ({ role, started }))).toEqual([
      { role: "context", started: false },
      { role: "context", started: false },
      { role: "current", started: true },
    ]);
    for (const turn of turns) {
      if (turn.update.kind !== "message") throw new Error("AGENT_TEST_TELEGRAM_UPDATE_INVALID");
      const actor = telegramInboundActor(turn.update.message);
      await telegramGroupJournalRepository.record(groupId, turn.update.message, actor!);
    }
    const journal = await database().query<{ content_text: string; row: string }>(
      `SELECT content_text, to_jsonb(message)::text AS row
         FROM telegram_group_messages message WHERE group_id = $1 ORDER BY sequence_id`,
      [groupId],
    );
    expect(journal.rows.map((row) => row.content_text)).toEqual([
      "[фото, в этом чате не открывается]",
      "[видео, 0:07, в этом чате не открывается]",
      "[фото, в этом чате не открывается]",
    ]);
    const queue = await database().query<{ row: string }>(
      "SELECT to_jsonb(item)::text AS row FROM telegram_ingress_updates item",
    );
    expect(queue.rows).toHaveLength(3);
    expect([...journal.rows, ...queue.rows].map((row) => row.row).join()).not.toContain("secret-");
  }, 15_000);

  // The last message of a series is asked for the whole of it (review of 29 December 2026).
  const photo = { photo: [{ file_id: "secret-p", file_unique_id: "p", height: 1, width: 1 }] };
  const video = {
    media_group_id: "album-2",
    video: { duration: 7, file_id: "secret-v", file_unique_id: "v", height: 1, width: 1 },
  };
  const toMia = {
    reply_to_message: {
      chat: { id: -1, type: "supergroup" },
      date: 1_798_545_000,
      from: { first_name: "Мия", id: 5, is_bot: true, username: "osinara_bot" },
      message_id: 1,
      text: "шутка",
    },
  };
  it.each<[string, Record<string, unknown>[], Record<string, unknown>]>([
    [
      "a question and a wordless photo go on with the conversation",
      [{ text: "что скажешь?" }, photo],
      { addressed: false, followsUp: true, words: "что скажешь?" },
    ],
    [
      "a photo that calls Mia and a wordless video are addressed",
      [{ ...photo, caption: "Мия, что тут?", media_group_id: "album-2" }, video],
      { addressed: true, words: "Мия, что тут?" },
    ],
    [
      "words to nobody and wordless videos in reply to Mia ask nothing of her",
      [{ text: "ахаха" }, { ...video, ...toMia }, { ...video, ...toMia }],
      { addressed: false, words: "ахаха" },
    ],
    [
      "wordless photos alone go on with nothing",
      [photo, photo],
      { addressed: false, followsUp: false, words: "" },
    ],
  ])("reads a series as a whole: %s", async (_case, messages, marker) => {
    const { chatId } = await externalGroup();
    const { drainWaiting, turns } = ingress();
    const base = randomInt(10_000, 1_000_000_000);
    await drainWaiting(messages.map((content, index) => update(chatId, base + index, content)));

    const last = turns.at(-1)?.update;
    if (last?.kind !== "message") throw new Error("AGENT_TEST_TELEGRAM_UPDATE_INVALID");
    expect(readTelegramSeriesMarker(last.message.raw)).toMatchObject(marker);
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      "the right",
      { document: { file_id: "secret-doc", file_name: "notes.md", file_unique_id: "u" } },
      "UPDATE telegram_groups SET tool_allowlist = ARRAY['import_telegram_attachment'] WHERE telegram_chat_id = $1",
    ],
    [
      "a family's trust",
      { voice: { duration: 3, file_id: "secret-voice", file_size: 9, mime_type: "audio/ogg" } },
      "UPDATE telegram_groups SET type = 'family_private' WHERE telegram_chat_id = $1",
    ],
  ])("takes a redelivery after the group got %s as a duplicate", async (_case, content, grant) => {
    const { chatId } = await externalGroup();
    const { deliver, settled, turns } = ingress();
    const raw = update(chatId, randomInt(10_000, 1_000_000_000), {
      caption: "Мия, видишь?",
      ...content,
    });

    await deliver(raw);
    await deliver(raw);
    await database().query(grant, [String(chatId)]);
    await deliver(raw);
    await settled();

    expect(turns.map((turn) => turn.started)).toEqual([true]);
    const stored = await database().query<{ payload: string; voice_file_id: string | null }>(
      "SELECT payload::text, voice_file_id FROM telegram_ingress_updates",
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]?.voice_file_id).toBeNull();
    expect(stored.rows[0]?.payload).not.toContain("secret-");
  });

  // Review of 29 December 2026: the refusal was not remembered until the note was queued.
  it.each([
    ["the first delivery died before queueing", true],
    ["a second delivery overtook the first", false],
  ])("keeps the file out when %s and the group became a family's", async (_case, dies) => {
    const { chatId } = await externalGroup();
    const raw = update(chatId, randomInt(10_000, 1_000_000_000), {
      caption: "Мия, послушай",
      voice: { duration: 3, file_id: "secret-voice", file_size: 9, mime_type: "audio/ogg" },
    });
    let decisions = 0;
    const { deliver, settled } = ingress(async () => {
      decisions += 1;
      if (decisions > 1) return;
      await database().query(
        "UPDATE telegram_groups SET type = 'family_private' WHERE telegram_chat_id = $1",
        [String(chatId)],
      );
      if (dies) throw new Error("AGENT_TEST_PROCESS_DIED");
      await deliver(raw);
    });

    if (dies) {
      await expect(deliver(raw)).rejects.toThrow("AGENT_TEST_PROCESS_DIED");
    }
    await deliver(raw);
    await settled();

    const stored = await database().query<{ row: string }>(
      "SELECT to_jsonb(item)::text AS row FROM telegram_ingress_updates item",
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]?.row).toContain("[голосовое, 0:03, в этом чате не открывается]");
    expect(stored.rows[0]?.row).not.toContain("secret-");
  });

  it("keeps nothing of a message from a group nobody connected", async () => {
    const { deliver, settled } = ingress();

    await deliver(
      update(-randomInt(1_000_000_000, 9_000_000_000), randomInt(10_000, 1_000_000_000), {
        caption: "не для Мии",
        document: { file_id: "secret-doc", file_name: "личное.md", file_unique_id: "u" },
      }),
    );
    await settled();

    const stored = await database().query("SELECT 1 FROM telegram_ingress_updates");
    expect(stored.rowCount).toBe(0);
  });
});
