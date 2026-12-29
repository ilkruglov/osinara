/**
 * PostgreSQL durable Telegram ingress integration tests.
 *
 * Constructs covered:
 * - `telegramIngressRepository.enqueue`: idempotent update ingestion with conflict detection.
 * - `telegramIngressRepository.acceptMedia`: trust-zone decisions and tombstones are update-id atomic.
 * - Receipt/drain policy revocation: live external policy prevents a previously accepted download.
 * - `telegramIngressRepository.claimNext`: per-continuation FIFO with independent queue progress.
 * - Lease ownership: expired work can be reclaimed while stale workers are rejected.
 * - Continuation aliases: Telegram group re-keying keeps one logical FIFO.
 * - Voice transcript persistence: paid provider results survive delivery retries.
 */
import type { TelegramMessage } from "eve/channels/telegram";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "./database.js";
import { NO_PRIVATE_BURST } from "./telegram-ingress-contract.js";
import { telegramIngressRepository } from "./telegram-ingress-repository.js";
import { claimStalledIngress } from "./telegram-ingress-stall.js";
import {
  BOT_USERNAME,
  groupMessage,
  repositories,
  telegramContext,
} from "./telegram-on-message.test-fixtures.js";
import { createTelegramMessageHandler } from "./telegram-on-message.js";
import { telegramRepository } from "./telegram-repository.js";
import {
  isClaimedTurnWork,
  pauseBeingSet,
  stillPendingAfter,
} from "./deploy/claimed-turn-work.test-support.js";

const integrationTestsEnabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const integrationDatabaseUrl = process.env.DATABASE_URL;
const LEASE_MILLISECONDS = 60_000;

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

function updateInput(updateId: string, continuationKey: string, text: string) {
  return {
    continuationKey,
    payload: {
      message: {
        chat: { id: continuationKey, type: "private" },
        message_id: Number(updateId),
        text,
      },
      update_id: Number(updateId),
    },
    updateId,
  };
}

describeWithDatabase("telegramIngressRepository", () => {
  beforeEach(async () => {
    await database().query(
      `TRUNCATE eve_session_event_cursors, telegram_ingress_ignored_updates,
         telegram_ingress_updates, telegram_ingress_continuation_aliases,
         telegram_ingress_queues CASCADE`,
    );
  });

  afterAll(async () => {
    await closeDatabase();
  });

  // 2 October 2026: a dispatched private message stayed processing for 8.5 hours unnoticed.
  it("claims a long-dispatched message for one stall alert", async () => {
    await telegramIngressRepository.enqueue(updateInput("1101", "telegram:private:111", "ты тут?"));
    const claim = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    await telegramIngressRepository.beginDispatch(claim!.updateId, claim!.leaseToken);
    await expect(claimStalledIngress(30 * 60 * 1000)).resolves.toEqual([]);

    await database().query(
      "UPDATE telegram_ingress_updates SET dispatch_started_at = now() - interval '31 minutes' WHERE update_id = 1101",
    );
    await expect(claimStalledIngress(30 * 60 * 1000)).resolves.toMatchObject([
      { chatType: "private", updateId: "1101" },
    ]);
    await expect(claimStalledIngress(30 * 60 * 1000)).resolves.toEqual([]);
  });

  // /code-review of 1.8.57–1.8.58: a message claimed just before the pause is not a Workflow run
  // yet, and the deploy's wait saw nothing; it counts until its dispatch had five minutes to start one.
  it("is counted by the deploy's wait from its claim until its dispatch is five minutes old", async () => {
    await telegramIngressRepository.enqueue(updateInput("1301", "telegram:private:131", "привет"));
    await expect(isClaimedTurnWork("ingress", "1301")).resolves.toBe(false);
    const claim = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    await expect(isClaimedTurnWork("ingress", "1301")).resolves.toBe(true);
    await telegramIngressRepository.beginDispatch(claim!.updateId, claim!.leaseToken);
    await expect(isClaimedTurnWork("ingress", "1301")).resolves.toBe(true);

    // Before its run exists the turn may wait out a group's pacing and a 429 pause in onMessage.
    await database().query(
      "UPDATE telegram_ingress_updates SET dispatch_started_at = now() - interval '4 minutes' WHERE update_id = 1301",
    );
    await expect(isClaimedTurnWork("ingress", "1301")).resolves.toBe(true);
    await database().query(
      "UPDATE telegram_ingress_updates SET dispatch_started_at = now() - interval '301 seconds' WHERE update_id = 1301",
    );
    await expect(isClaimedTurnWork("ingress", "1301")).resolves.toBe(false);
  });

  // /code-review of the drain fix, 9 November 2026: a claim that read no pause before the pause
  // committed was still in its transaction when the deploy's wait looked; it now waits for the pause.
  it("waits for a pause being set and then claims nothing", async () => {
    await telegramIngressRepository.enqueue(updateInput("1401", "telegram:private:141", "привет"));
    const pause = await pauseBeingSet();
    try {
      const claim = telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
      const waited = await stillPendingAfter(claim, 300);
      await pause.commit();

      expect(waited).toBe(true);
      await expect(claim).resolves.toBeNull();
    } finally {
      await database().query("DELETE FROM deploy_turn_pause");
    }
  });

  // Codex review, 6 November 2026: the deploy stopped the poller, yet the webhook's own drain
  // claimed a new message after the deploy saw no running turn, and the stop cut that turn.
  it("claims nothing while a deploy pauses new turns, and again once the pause is over", async () => {
    await telegramIngressRepository.enqueue(updateInput("1201", "telegram:private:121", "привет"));
    await database().query(
      `INSERT INTO deploy_turn_pause (paused_until) VALUES (now() + interval '15 minutes')
       ON CONFLICT (singleton) DO UPDATE SET paused_until = EXCLUDED.paused_until`,
    );
    try {
      await expect(
        telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST),
      ).resolves.toBeNull();
      // A pause the controller left behind expires on its own.
      await database().query(
        "UPDATE deploy_turn_pause SET paused_until = now() - interval '1 second'",
      );
      await expect(
        telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST),
      ).resolves.toMatchObject({ updateId: "1201" });
    } finally {
      await database().query("DELETE FROM deploy_turn_pause");
    }
  });

  it("deduplicates an identical update and rejects a conflicting replay", async () => {
    const update = updateInput("1001", "telegram:private:101", "первое сообщение");

    await expect(telegramIngressRepository.enqueue(update)).resolves.toBe("inserted");
    await expect(telegramIngressRepository.enqueue(update)).resolves.toBe("duplicate");
    await expect(
      telegramIngressRepository.enqueue({
        ...update,
        payload: { ...update.payload, forged: true },
      }),
    ).rejects.toThrowError(/AGENT_TELEGRAM_UPDATE_CONFLICT/);

    const count = await database().query<{ count: string }>(
      "SELECT count(*)::text AS count FROM telegram_ingress_updates",
    );
    expect(count.rows[0]?.count).toBe("1");
  });

  it("remembers the refusal of a photo and queues only the note of it", async () => {
    const family = await database().query<{ id: string }>(
      "INSERT INTO families (name) VALUES ('Ingress rich family') RETURNING id",
    );
    await database().query(
      `INSERT INTO telegram_groups
         (family_id, telegram_chat_id, title, type, message_mode, tool_allowlist)
       VALUES ($1, '-100-rich', 'Rich group', 'external', 'addressed_only', '{}')`,
      [family.rows[0]!.id],
    );
    const update = updateInput("1003", "telegram:group:-100-rich", "пост канала с фото");
    const described = {
      ...update,
      payload: {
        ...update.payload,
        message: {
          caption: "пост канала с фото",
          osinara_refused_media: { kind: "photo", note: "[фото, в этом чате не открывается]" },
        },
      },
    };

    await expect(
      telegramIngressRepository.acceptMedia({
        chatId: "-100-rich",
        chatType: "supergroup",
        mediaKind: "native_photo",
        describable: true,
        updateId: update.updateId,
      }),
    ).resolves.toBe("described");
    // The update with its file never gets in, before the note or after it.
    await expect(telegramIngressRepository.enqueue(update)).resolves.toBe("duplicate");
    await expect(telegramIngressRepository.enqueue(described)).resolves.toBe("inserted");
    await expect(telegramIngressRepository.enqueue(described)).resolves.toBe("duplicate");
    await expect(telegramIngressRepository.enqueue(update)).resolves.toBe("duplicate");
  });

  it("treats a redelivered rich post with its file as the duplicate of its stored text-only shape", async () => {
    const blocks = [
      { photo: [{ file_id: "p-redelivered", file_unique_id: "u" }], type: "photo" },
      { text: "пост", type: "paragraph" },
    ];
    const withFile = {
      ...updateInput("1004", "telegram:group:-100-rich-again", "пост"),
      payload: { message: { chat: { id: -100 }, rich_message: { blocks } }, update_id: 1004 },
    };
    const textOnly = {
      ...withFile,
      payload: {
        message: {
          chat: { id: -100 },
          rich_message: { blocks: [{ text: "пост", type: "paragraph" }] },
        },
        update_id: 1004,
      },
    };

    await expect(telegramIngressRepository.enqueue(textOnly)).resolves.toBe("inserted");
    await expect(telegramIngressRepository.enqueue(withFile)).resolves.toBe("duplicate");
    await expect(
      telegramIngressRepository.enqueue({
        ...withFile,
        payload: { ...withFile.payload, update_id: 1005 },
      }),
    ).rejects.toMatchObject({ code: "AGENT_TELEGRAM_UPDATE_CONFLICT" });
  });

  it("keeps a rejected update tombstoned after the group becomes family-private", async () => {
    const family = await database().query<{ id: string }>(
      "INSERT INTO families (name) VALUES ('Ingress policy family') RETURNING id",
    );
    await database().query(
      `INSERT INTO telegram_groups
         (family_id, telegram_chat_id, title, type, message_mode, tool_allowlist)
       VALUES ($1, '-100-policy', 'Policy group', 'external', 'addressed_only', '{}')`,
      [family.rows[0]!.id],
    );
    const update = updateInput("1002", "telegram:group:-100-policy", "повтор после смены зоны");

    await expect(
      telegramIngressRepository.acceptMedia({
        chatId: "-100-policy",
        chatType: "supergroup",
        mediaKind: "native_photo",
        updateId: update.updateId,
      }),
    ).resolves.toBe("dropped");
    await database().query(
      "UPDATE telegram_groups SET type = 'family_private' WHERE telegram_chat_id = '-100-policy'",
    );
    await expect(
      telegramIngressRepository.acceptMedia({
        chatId: "-100-policy",
        chatType: "supergroup",
        mediaKind: "native_photo",
        updateId: update.updateId,
      }),
    ).resolves.toBe("dropped");
    await expect(telegramIngressRepository.enqueue(update)).resolves.toBe("duplicate");

    const retained = await database().query<{ ignored: string; queued: string }>(
      `SELECT
         (SELECT count(*)::text FROM telegram_ingress_ignored_updates) AS ignored,
         (SELECT count(*)::text FROM telegram_ingress_updates) AS queued`,
    );
    expect(retained.rows[0]).toEqual({ ignored: "1", queued: "0" });
    await expect(
      telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST),
    ).resolves.toBeNull();
  });

  it("accepts allowlisted static-image candidates and tombstones unsupported external media", async () => {
    const family = await database().query<{ id: string }>(
      "INSERT INTO families (name) VALUES ('External photo family') RETURNING id",
    );
    await database().query(
      `INSERT INTO telegram_groups
         (family_id, telegram_chat_id, title, type, message_mode, tool_allowlist)
       VALUES ($1, '-100-photo', 'Photo group', 'external', 'addressed_only',
         ARRAY['inspect_workspace_image'])`,
      [family.rows[0]!.id],
    );

    await expect(
      telegramIngressRepository.acceptMedia({
        chatId: "-100-photo",
        chatType: "supergroup",
        mediaKind: "native_photo",
        updateId: "1010",
      }),
    ).resolves.toBe("accepted");
    await expect(
      telegramIngressRepository.acceptMedia({
        chatId: "-100-photo",
        chatType: "supergroup",
        mediaKind: "image_document_candidate",
        updateId: "1011",
      }),
    ).resolves.toBe("accepted");
    await expect(
      telegramIngressRepository.acceptMedia({
        chatId: "-100-photo",
        chatType: "supergroup",
        mediaKind: "unsupported_media",
        updateId: "1014",
      }),
    ).resolves.toBe("dropped");

    const ignored = await database().query<{ update_id: string }>(
      "SELECT update_id::text FROM telegram_ingress_ignored_updates ORDER BY update_id",
    );
    expect(ignored.rows).toEqual([{ update_id: "1014" }]);
  });

  // Plan 2026-12-03, part 2: PDF, Word and PowerPoint reach an external group's model only with its
  // documents right, decided before anything is downloaded.
  it("accepts office documents only for an external group with the documents right", async () => {
    const family = await database().query<{ id: string }>(
      "INSERT INTO families (name) VALUES ('External documents family') RETURNING id",
    );
    await database().query(
      `INSERT INTO telegram_groups
         (family_id, telegram_chat_id, title, type, message_mode, tool_allowlist)
       VALUES
         ($1, '-100-docs', 'Documents group', 'external', 'addressed_only', ARRAY['read_documents']),
         ($1, '-100-no-docs', 'No documents group', 'external', 'addressed_only',
           ARRAY['inspect_workspace_image'])`,
      [family.rows[0]!.id],
    );

    await expect(
      telegramIngressRepository.acceptMedia({
        chatId: "-100-docs",
        chatType: "supergroup",
        mediaKind: "office_document_candidate",
        updateId: "1031",
      }),
    ).resolves.toBe("accepted");
    await expect(
      telegramIngressRepository.acceptMedia({
        chatId: "-100-no-docs",
        chatType: "supergroup",
        mediaKind: "office_document_candidate",
        updateId: "1032",
      }),
    ).resolves.toBe("dropped");
  });

  it("accepts text-document candidates only for an external group with attachment import enabled", async () => {
    const family = await database().query<{ id: string }>(
      "INSERT INTO families (name) VALUES ('External text attachment family') RETURNING id",
    );
    await database().query(
      `INSERT INTO telegram_groups
         (family_id, telegram_chat_id, title, type, message_mode, tool_allowlist)
       VALUES
         ($1, '-100-text-enabled', 'Text enabled', 'external', 'addressed_only',
          ARRAY['import_telegram_attachment']),
         ($1, '-100-text-disabled', 'Text disabled', 'external', 'addressed_only', '{}')`,
      [family.rows[0]!.id],
    );

    await expect(
      telegramIngressRepository.acceptMedia({
        chatId: "-100-text-enabled",
        chatType: "supergroup",
        mediaKind: "text_document_candidate",
        updateId: "1015",
      }),
    ).resolves.toBe("accepted");
    await expect(
      telegramIngressRepository.acceptMedia({
        chatId: "-100-text-disabled",
        chatType: "supergroup",
        mediaKind: "text_document_candidate",
        updateId: "1016",
      }),
    ).resolves.toBe("dropped");
    await expect(
      database().query("SELECT 1 FROM telegram_ingress_ignored_updates WHERE update_id = 1016"),
    ).resolves.toMatchObject({ rowCount: 1 });
  });

  it("tombstones a photo when any persisted external capability is malformed", async () => {
    const family = await database().query<{ id: string }>(
      "INSERT INTO families (name) VALUES ('Malformed photo policy family') RETURNING id",
    );
    await database().query(
      `INSERT INTO telegram_groups
         (family_id, telegram_chat_id, title, type, message_mode, tool_allowlist)
       VALUES ($1, '-100-malformed-photo', 'Malformed photo policy', 'external',
         'addressed_only', ARRAY['inspect_workspace_image', 'unknown_tool'])`,
      [family.rows[0]!.id],
    );

    await expect(
      telegramIngressRepository.acceptMedia({
        chatId: "-100-malformed-photo",
        chatType: "supergroup",
        mediaKind: "native_photo",
        updateId: "1013",
      }),
    ).resolves.toBe("dropped");
    await expect(
      database().query("SELECT 1 FROM telegram_ingress_ignored_updates WHERE update_id = 1013"),
    ).resolves.toMatchObject({ rowCount: 1 });
  });

  it("rechecks revoked external photo policy between receipt and drain", async () => {
    await database().query("DELETE FROM families WHERE name = 'Revoked photo family'");
    const family = await database().query<{ id: string }>(
      "INSERT INTO families (name) VALUES ('Revoked photo family') RETURNING id",
    );
    await database().query(
      `INSERT INTO telegram_groups
         (family_id, telegram_chat_id, title, type, message_mode, tool_allowlist)
       VALUES ($1, '-100-revoked-photo', 'Revoked photo group', 'external',
         'addressed_only', ARRAY['inspect_workspace_image'])`,
      [family.rows[0]!.id],
    );
    await expect(
      telegramIngressRepository.acceptMedia({
        chatId: "-100-revoked-photo",
        chatType: "supergroup",
        mediaKind: "native_photo",
        updateId: "1012",
      }),
    ).resolves.toBe("accepted");

    // Revocation after receipt must win at the live onMessage boundary before any remote download.
    await database().query(
      "UPDATE telegram_groups SET tool_allowlist = '{}' WHERE telegram_chat_id = '-100-revoked-photo'",
    );
    const repository = repositories();
    repository.telegram.findGroup.mockImplementation(telegramRepository.findGroup);
    const message: TelegramMessage = {
      ...groupMessage(`@${BOT_USERNAME} что изображено?`),
      attachments: [{ fileId: "photo-file", fileUniqueId: "photo-id", kind: "photo" }],
      chat: { id: "-100-revoked-photo", title: "Revoked photo group", type: "supergroup" },
      raw: {
        date: 1_700_000_000,
        photo: [{ file_id: "photo-file", height: 640, width: 640 }],
      },
    };

    await expect(
      createTelegramMessageHandler(repository)(telegramContext().context, message),
    ).resolves.toBeNull();
    expect(repository.journal.record).not.toHaveBeenCalled();
    expect(repository.attachments.persist).not.toHaveBeenCalled();
    expect(repository.session.prepareTurn).not.toHaveBeenCalled();
  });

  it("claims only the oldest update per queue while another queue progresses", async () => {
    await telegramIngressRepository.enqueue(updateInput("2001", "telegram:private:101", "один"));
    await telegramIngressRepository.enqueue(updateInput("2002", "telegram:private:101", "два"));
    await telegramIngressRepository.enqueue(
      updateInput("2003", "telegram:private:202", "другая очередь"),
    );

    const first = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    const independent = await telegramIngressRepository.claimNext(
      LEASE_MILLISECONDS,
      NO_PRIVATE_BURST,
    );
    const blocked = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);

    expect(first?.updateId).toBe("2001");
    expect(independent?.updateId).toBe("2003");
    expect(blocked).toBeNull();

    await telegramIngressRepository.completeWithSession(
      first!.updateId,
      first!.leaseToken,
      "eve-session-2001",
      4,
    );

    await expect(
      telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST),
    ).resolves.toMatchObject({
      updateId: "2002",
    });
  });

  // 26 September 2026: five private messages in a minute gave five turns, each answering a message
  // the next one had already changed. The head waits for the chat to go quiet.
  it("holds a private head while its chat is still receiving a burst", async () => {
    const burst = { maxWaitMilliseconds: 60_000, quietMilliseconds: 30_000 };
    await telegramIngressRepository.enqueue(updateInput("2101", "telegram:private:101", "раз"));
    await telegramIngressRepository.enqueue(updateInput("2102", "telegram:private:101", "два"));

    expect(await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, burst)).toBeNull();
    const wait = await telegramIngressRepository.heldChatReadyIn!(burst);
    expect(wait).toBeGreaterThan(25_000);
    expect(wait).toBeLessThanOrEqual(30_000);
    // Past the cap the head is claimed whatever the chat is doing.
    await database().query(
      "UPDATE telegram_ingress_updates SET received_at = now() - interval '61 seconds' WHERE update_id = 2101",
    );
    expect((await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, burst))?.updateId).toBe(
      "2101",
    );
    expect(await telegramIngressRepository.heldChatReadyIn!(burst)).toBeNull();
  });

  // 25 November 2026: an album arrives as separate updates a moment apart. In a group the head
  // waits while an album of its queue is still arriving, so the series takes the whole album; a
  // group without an album arriving is not held, and the drain is told when to wake.
  it("holds a group head while an album of its queue is still arriving", async () => {
    const burst = { maxWaitMilliseconds: 60_000, quietMilliseconds: 30_000 };
    await telegramIngressRepository.enqueue(groupInput("2151", 1, false));
    const first = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, burst);
    expect(first?.updateId).toBe("2151");
    await telegramIngressRepository.complete("2151", first!.leaseToken);

    await telegramIngressRepository.enqueue(groupInput("2152", 1, false));
    await telegramIngressRepository.enqueue(groupInput("2153", 1, true));
    expect(await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, burst)).toBeNull();
    const wait = await telegramIngressRepository.heldChatReadyIn!(burst);
    expect(wait).toBeGreaterThan(25_000);
    expect(wait).toBeLessThanOrEqual(30_000);
    // Quiet since the album's last photo: the head goes.
    await database().query(
      "UPDATE telegram_ingress_updates SET received_at = now() - interval '31 seconds' WHERE update_id IN (2152, 2153)",
    );
    expect((await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, burst))?.updateId).toBe(
      "2152",
    );
    expect(await telegramIngressRepository.heldChatReadyIn!(burst)).toBeNull();
  });

  it("lists the pending tail behind a claimed head without leasing it", async () => {
    await telegramIngressRepository.enqueue(updateInput("2201", "telegram:private:101", "раз"));
    await telegramIngressRepository.enqueue(updateInput("2202", "telegram:private:101", "два"));
    await telegramIngressRepository.enqueue(updateInput("2203", "telegram:private:101", "три"));
    const head = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);

    const tail = await telegramIngressRepository.listPendingAfter({
      afterUpdateId: head!.updateId,
      limit: 1,
      queueId: head!.queueId,
    });
    expect(tail.map((row) => (row.payload.message as { text: string }).text)).toEqual(["два"]);
    expect(tail[0]?.receivedAt).toBeInstanceOf(Date);
    await expect(
      telegramIngressRepository.listPendingAfter({
        afterUpdateId: head!.updateId,
        limit: 10,
        queueId: head!.queueId,
      }),
    ).resolves.toHaveLength(2);
    // Reading the tail leases nothing: the next claim still takes the second message.
    await telegramIngressRepository.complete(head!.updateId, head!.leaseToken);
    await expect(
      telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST),
    ).resolves.toMatchObject({ updateId: "2202" });
  });

  it("leases the accepted run behind a claimed head and leaves the rest pending", async () => {
    await telegramIngressRepository.enqueue(updateInput("2101", "telegram:private:101", "раз"));
    await telegramIngressRepository.enqueue(updateInput("2102", "telegram:private:101", "два"));
    await telegramIngressRepository.enqueue(updateInput("2103", "telegram:private:101", "три"));
    await telegramIngressRepository.enqueue(updateInput("2104", "telegram:private:101", "четыре"));
    const head = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    expect(head?.updateId).toBe("2101");

    const followers = await telegramIngressRepository.claimFollowing({
      accept: (payload) => (payload.message as { text: string }).text !== "четыре",
      afterUpdateId: head!.updateId,
      albumQuietMilliseconds: 0,
      leaseMilliseconds: LEASE_MILLISECONDS,
      limit: 4,
      queueId: head!.queueId,
    });

    expect(followers.map((claim) => claim.updateId)).toEqual(["2102", "2103"]);
    expect(new Set(followers.map((claim) => claim.leaseToken)).size).toBe(2);
    // The refused item stays pending behind the leased run and becomes the next head later.
    await expect(
      telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST),
    ).resolves.toBeNull();
    for (const claim of [head!, ...followers]) {
      await telegramIngressRepository.complete(claim.updateId, claim.leaseToken);
    }
    await expect(
      telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST),
    ).resolves.toMatchObject({
      updateId: "2104",
    });
  });

  /** The run behind a claimed head, every candidate accepted. */
  function follow(
    head: { queueId: string; updateId: string },
    limit = 9,
    albumQuietMilliseconds = 0,
  ) {
    return telegramIngressRepository.claimFollowing({
      accept: () => true,
      afterUpdateId: head.updateId,
      albumQuietMilliseconds,
      leaseMilliseconds: LEASE_MILLISECONDS,
      limit,
      queueId: head.queueId,
    });
  }

  // Review of the album series, 26 November 2026.
  function groupInput(updateId: string, author: number, album: boolean) {
    const input = updateInput(updateId, "telegram:group:-100", "");
    return {
      ...input,
      payload: {
        ...input.payload,
        message: {
          ...input.payload.message,
          chat: { id: -100, type: "supergroup" },
          from: { first_name: `user${author}`, id: author, is_bot: false },
          ...(album ? { media_group_id: `album-${author}` } : { text: "смотрите" }),
        },
      },
    };
  }

  // The follow-up query sorted the text of `update_id`, so 100 came before 99.
  it("takes a run in update order across a power of ten", async () => {
    for (let id = 98; id <= 108; id += 1) {
      await telegramIngressRepository.enqueue(
        updateInput(String(id), "telegram:private:101", `m${id}`),
      );
    }
    const head = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    expect(head?.updateId).toBe("98");

    const followers = await follow(head!);

    expect(followers.map((claim) => claim.updateId)).toEqual([
      "99",
      "100",
      "101",
      "102",
      "103",
      "104",
      "105",
      "106",
      "107",
    ]);
  });

  // A restart leaves a leased run `processing` with an expired lease; the follow-up skipped it
  // and took a later pending message, so the rest of an album went one turn per photo and a later
  // text was answered before the photos.
  it("takes the members leased before a restart in order and stops at a live lease", async () => {
    for (const [id, text] of [
      ["4001", "раз"],
      ["4002", "два"],
      ["4003", "три"],
      ["4004", "четыре"],
    ]) {
      await telegramIngressRepository.enqueue(updateInput(id!, "telegram:private:101", text!));
    }
    const first = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    await follow(first!, 2);
    await telegramIngressRepository.complete(first!.updateId, first!.leaseToken);
    await telegramIngressRepository.enqueue(updateInput("4005", "telegram:private:101", "пять"));
    await telegramIngressRepository.releaseStaleLeases();

    const head = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    expect(head?.updateId).toBe("4002");
    const followers = await follow(head!);
    expect(followers.map((claim) => claim.updateId)).toEqual(["4003", "4004", "4005"]);

    // A member another drain still holds is a barrier: nothing after it is taken.
    await database().query(
      "UPDATE telegram_ingress_updates SET status = 'pending', lease_token = NULL, lease_expires_at = NULL WHERE update_id IN (4004, 4005)",
    );
    await database().query(
      "UPDATE telegram_ingress_updates SET status = 'processing', lease_token = gen_random_uuid(), lease_expires_at = now() + interval '1 hour' WHERE update_id = 4004",
    );
    await telegramIngressRepository.enqueue(updateInput("4006", "telegram:private:101", "шесть"));
    const again = await follow({ queueId: head!.queueId, updateId: "4003" });
    expect(again).toEqual([]);
  });

  // The mark is ours and lives beside Telegram's update, not inside it (26 November 2026): inside,
  // a redelivery of the update compared unequal, and the channel answered 500 forever.
  it("marks the members of an addressed series beside their stored update", async () => {
    await telegramIngressRepository.enqueue(groupInput("4401", 1, true));
    await telegramIngressRepository.enqueue(groupInput("4402", 1, false));

    await telegramIngressRepository.markSeriesAddressed(["4401", "4402"]);

    const rows = await database().query<{
      addressed: boolean;
      in_payload: boolean;
      update_id: string;
    }>(
      `SELECT update_id::text, series_addressed AS addressed,
              payload #> '{message,osinara_series_addressed}' IS NOT NULL AS in_payload
         FROM telegram_ingress_updates WHERE update_id IN (4401, 4402) ORDER BY update_id`,
    );
    expect(rows.rows).toEqual([
      { addressed: true, in_payload: false, update_id: "4401" },
      { addressed: true, in_payload: false, update_id: "4402" },
    ]);
    await expect(telegramIngressRepository.enqueue(groupInput("4401", 1, true))).resolves.toBe(
      "duplicate",
    );
    // The claims carry the mark to the drain.
    const head = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    expect(head?.seriesAddressed).toBe(true);
    expect((await follow(head!)).map((claim) => claim.seriesAddressed)).toEqual([true]);
  });

  it("leaves an album that is still arriving to its own series", async () => {
    await telegramIngressRepository.enqueue(groupInput("4101", 1, false));
    const head = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    await telegramIngressRepository.enqueue(groupInput("4102", 1, true));

    expect(await follow(head!, 9, 30_000)).toEqual([]);
  });

  it("lets a button press and another author's message past an arriving album", async () => {
    const burst = { maxWaitMilliseconds: 60_000, quietMilliseconds: 30_000 };
    await telegramIngressRepository.enqueue({
      continuationKey: "telegram:group:-100",
      payload: {
        callback_query: {
          data: "approve",
          from: { first_name: "user1", id: 1, is_bot: false },
          id: "cb-1",
          message: { chat: { id: -100, type: "supergroup" }, message_id: 7 },
        },
        update_id: 4201,
      },
      updateId: "4201",
    });
    await telegramIngressRepository.enqueue(groupInput("4202", 1, true));
    const button = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, burst);
    expect(button?.updateId).toBe("4201");
    await telegramIngressRepository.complete(button!.updateId, button!.leaseToken);
    await database().query("DELETE FROM telegram_ingress_updates WHERE update_id = 4202");

    await telegramIngressRepository.enqueue(groupInput("4203", 1, false));
    await telegramIngressRepository.enqueue(groupInput("4204", 2, true));
    expect((await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, burst))?.updateId).toBe(
      "4203",
    );
  });

  // The wake-up counted the cap from the earliest arrival in the queue, not from the head, and
  // gave up on a queue the claim still held when updates arrived out of order.
  it("counts the wake-up cap from the head of the queue", async () => {
    const burst = { maxWaitMilliseconds: 20_000, quietMilliseconds: 2_000 };
    await telegramIngressRepository.enqueue(groupInput("4301", 1, true));
    await telegramIngressRepository.enqueue(groupInput("4302", 1, false));
    await database().query(
      "UPDATE telegram_ingress_updates SET received_at = now() - interval '1 second' WHERE update_id = 4301",
    );
    await database().query(
      "UPDATE telegram_ingress_updates SET received_at = now() - interval '24 seconds' WHERE update_id = 4302",
    );

    expect(await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, burst)).toBeNull();
    const wait = await telegramIngressRepository.heldChatReadyIn!(burst);
    expect(wait).not.toBeNull();
    expect(wait!).toBeLessThanOrEqual(2_000);
  });

  it("persists a monotonic Eve event cursor atomically with ingress completion", async () => {
    const continuationKey = "telegram:private:cursor";
    const sessionId = "eve-session-cursor";
    await telegramIngressRepository.enqueue(updateInput("2101", continuationKey, "первый turn"));
    const first = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    await telegramIngressRepository.completeWithSession(
      first!.updateId,
      first!.leaseToken,
      sessionId,
      4,
    );
    await expect(telegramIngressRepository.sessionEventStreamCursor(sessionId)).resolves.toBe(4);

    // A stale boundary cannot complete ingress unless its cursor update commits in the same transaction.
    await telegramIngressRepository.enqueue(updateInput("2102", continuationKey, "второй turn"));
    const second = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    await expect(
      telegramIngressRepository.completeWithSession(
        second!.updateId,
        second!.leaseToken,
        sessionId,
        3,
      ),
    ).rejects.toThrowError(/AGENT_TELEGRAM_SESSION_CURSOR_REGRESSION/u);
    await expect(
      database().query<{ status: string }>(
        "SELECT status FROM telegram_ingress_updates WHERE update_id = 2102",
      ),
    ).resolves.toMatchObject({ rows: [{ status: "processing" }] });
    await expect(telegramIngressRepository.sessionEventStreamCursor(sessionId)).resolves.toBe(4);

    await telegramIngressRepository.completeWithSession(
      second!.updateId,
      second!.leaseToken,
      sessionId,
      7,
    );
    await expect(telegramIngressRepository.sessionEventStreamCursor(sessionId)).resolves.toBe(7);
  });

  it("reclaims an expired lease and rejects the stale worker token", async () => {
    await telegramIngressRepository.enqueue(updateInput("3001", "telegram:private:101", "lease"));
    const first = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    expect(first).not.toBeNull();
    await database().query(
      "UPDATE telegram_ingress_updates SET lease_expires_at = now() - interval '1 second' WHERE update_id = $1",
      [first!.updateId],
    );

    const reclaimed = await telegramIngressRepository.claimNext(
      LEASE_MILLISECONDS,
      NO_PRIVATE_BURST,
    );

    expect(reclaimed?.updateId).toBe(first?.updateId);
    expect(reclaimed?.leaseToken).not.toBe(first?.leaseToken);
    await expect(
      telegramIngressRepository.completeWithSession(
        first!.updateId,
        first!.leaseToken,
        "stale-session",
        1,
      ),
    ).rejects.toThrowError(/AGENT_TELEGRAM_LEASE_LOST/);
  });

  it("releases every live processing lease so a restarted process can reclaim at once", async () => {
    await telegramIngressRepository.enqueue(updateInput("3101", "telegram:private:101", "restart"));
    await telegramIngressRepository.enqueue(
      updateInput("3102", "telegram:private:101", "queued behind"),
    );
    const first = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    expect(first?.updateId).toBe("3101");
    await expect(
      telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST),
    ).resolves.toBeNull();

    await expect(telegramIngressRepository.releaseStaleLeases()).resolves.toBe(1);

    const reclaimed = await telegramIngressRepository.claimNext(
      LEASE_MILLISECONDS,
      NO_PRIVATE_BURST,
    );
    expect(reclaimed?.updateId).toBe("3101");
    expect(reclaimed?.attemptCount).toBe(2);
    expect(reclaimed?.leaseToken).not.toBe(first?.leaseToken);
    // The dead process's token must not be able to complete the reclaimed item.
    await expect(
      telegramIngressRepository.complete(first!.updateId, first!.leaseToken),
    ).rejects.toThrowError(/AGENT_TELEGRAM_LEASE_LOST/);
  });

  it("keeps new Telegram anchors in the same logical FIFO", async () => {
    await telegramIngressRepository.enqueue(updateInput("4001", "telegram:group:old", "первое"));
    const first = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    expect(first).not.toBeNull();

    await telegramIngressRepository.rekeyQueue({
      nextContinuationKey: "telegram:group:new",
      previousContinuationKey: "telegram:group:old",
      queueId: first!.queueId,
    });
    await telegramIngressRepository.enqueue(updateInput("4002", "telegram:group:new", "следующее"));
    await telegramIngressRepository.release(first!.updateId, first!.leaseToken, {
      code: "AGENT_TELEGRAM_DELIVERY_INTERRUPTED",
      message: "Передача сообщения в Eve была прервана. Обработка будет запущена повторно",
    });

    const reclaimed = await telegramIngressRepository.claimNext(
      LEASE_MILLISECONDS,
      NO_PRIVATE_BURST,
    );
    expect(reclaimed).toMatchObject({
      deliveryContinuationKey: "telegram:group:new",
      queueId: first!.queueId,
      updateId: "4001",
    });
  });

  it("persists one voice transcript across a released delivery attempt", async () => {
    await telegramIngressRepository.enqueue({
      ...updateInput("5001", "telegram:private:101", ""),
      voice: {
        fileId: "telegram-file-5001",
        fileSize: 512,
        mimeType: "audio/ogg",
      },
    });
    const first = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);

    await telegramIngressRepository.beginVoiceTranscription(first!.updateId, first!.leaseToken);
    await telegramIngressRepository.saveVoiceTranscript(
      first!.updateId,
      first!.leaseToken,
      "Купи молоко",
    );
    await telegramIngressRepository.release(first!.updateId, first!.leaseToken, {
      code: "AGENT_TELEGRAM_DELIVERY_INTERRUPTED",
      message: "Передача сообщения в Eve была прервана. Обработка будет запущена повторно",
    });
    const reclaimed = await telegramIngressRepository.claimNext(
      LEASE_MILLISECONDS,
      NO_PRIVATE_BURST,
    );

    expect(reclaimed).toMatchObject({
      transcript: "Купи молоко",
      updateId: "5001",
      voice: {
        fileId: "telegram-file-5001",
        fileSize: 512,
        mimeType: "audio/ogg",
      },
    });
    await expect(
      telegramIngressRepository.beginVoiceTranscription(reclaimed!.updateId, reclaimed!.leaseToken),
    ).resolves.toBe("completed");
    await expect(
      telegramIngressRepository.saveVoiceTranscript(
        reclaimed!.updateId,
        reclaimed!.leaseToken,
        "Другой результат",
      ),
    ).rejects.toThrowError(/AGENT_VOICE_TRANSCRIPT_CONFLICT/);
  });

  it("does not repeat a provider call after transcription started without a saved result", async () => {
    await telegramIngressRepository.enqueue({
      ...updateInput("5002", "telegram:private:101", ""),
      voice: { fileId: "telegram-file-5002" },
    });
    const first = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    await telegramIngressRepository.beginVoiceTranscription(first!.updateId, first!.leaseToken);
    await telegramIngressRepository.release(first!.updateId, first!.leaseToken, {
      code: "AGENT_PROCESS_INTERRUPTED",
      message: "Процесс был прерван",
    });
    const reclaimed = await telegramIngressRepository.claimNext(
      LEASE_MILLISECONDS,
      NO_PRIVATE_BURST,
    );

    await expect(
      telegramIngressRepository.beginVoiceTranscription(reclaimed!.updateId, reclaimed!.leaseToken),
    ).rejects.toThrowError(/AGENT_VOICE_TRANSCRIPTION_RECOVERY_REQUIRED/);
  });

  it("does not repeat an Eve dispatch after its durable start marker", async () => {
    await telegramIngressRepository.enqueue(
      updateInput("6001", "telegram:private:101", "действие"),
    );
    const first = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    await telegramIngressRepository.beginDispatch(first!.updateId, first!.leaseToken);
    await telegramIngressRepository.release(first!.updateId, first!.leaseToken, {
      code: "AGENT_PROCESS_INTERRUPTED",
      message: "Процесс был прерван",
    });
    const reclaimed = await telegramIngressRepository.claimNext(
      LEASE_MILLISECONDS,
      NO_PRIVATE_BURST,
    );

    await expect(
      telegramIngressRepository.beginDispatch(reclaimed!.updateId, reclaimed!.leaseToken),
    ).rejects.toThrowError(/AGENT_TELEGRAM_DISPATCH_RECOVERY_REQUIRED/);
  });

  it("dispatches again a message Eve refused before delivery for a missing session hook", async () => {
    await telegramIngressRepository.enqueue(updateInput("6002", "telegram:private:101", "привет"));
    const first = await telegramIngressRepository.claimNext(LEASE_MILLISECONDS, NO_PRIVATE_BURST);
    await telegramIngressRepository.beginDispatch(first!.updateId, first!.leaseToken);
    await telegramIngressRepository.releaseUndelivered(first!.updateId, first!.leaseToken, {
      code: "AGENT_TELEGRAM_SESSION_HOOK_PENDING",
      message: "Сессия ещё не готова",
    });
    const reclaimed = await telegramIngressRepository.claimNext(
      LEASE_MILLISECONDS,
      NO_PRIVATE_BURST,
    );

    expect(reclaimed?.updateId).toBe("6002");
    expect(reclaimed?.attemptCount).toBe(2);
    await expect(
      telegramIngressRepository.beginDispatch(reclaimed!.updateId, reclaimed!.leaseToken),
    ).resolves.toBeUndefined();
  });
});
