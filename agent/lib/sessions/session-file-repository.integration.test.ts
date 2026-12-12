/**
 * Documents a session names at DeepSeek: PostgreSQL tests (plan 2026-12-03, part 2).
 *
 * Constructs covered:
 * - `prepareTurn` rotates a session, handing its thread over, when a turn could take its documents
 *   past a request's 20, or when its oldest file is 29 days old (DeepSeek keeps a file 30 days and
 *   refuses a request naming a gone one).
 * - The files of a retired or deleted session, and expired ones, come due for deletion at
 *   DeepSeek; a failed deletion waits longer each time, a done one is not offered again.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../database.js";
import { sessionFileRepository } from "./session-file-repository.js";
import { sessionRepository } from "./session-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

const NOW = new Date("2026-12-04T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1_000;

async function fixture() {
  const family = await database().query<{ id: string }>(
    "INSERT INTO families (name) VALUES ('Документы') RETURNING id",
  );
  const user = await database().query<{ id: string }>(
    `INSERT INTO users (telegram_user_id, display_name)
     VALUES ('document-owner', 'Владелец') RETURNING id`,
  );
  await database().query(
    `INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')`,
    [family.rows[0]!.id, user.rows[0]!.id],
  );
  return { familyId: family.rows[0]!.id, userId: user.rows[0]!.id };
}

function turn(data: Awaited<ReturnType<typeof fixture>>, now = NOW) {
  return sessionRepository.prepareTurn({
    baseContinuationToken: "707::",
    familyId: data.familyId,
    groupId: null,
    kind: "canonical",
    now,
    scope: "personal",
    telegramForumTopicId: null,
    userId: data.userId,
  });
}

let recorded = 0;

async function recordFiles(sessionId: string, count: number, uploadedAt: Date) {
  for (let index = 0; index < count; index += 1) {
    recorded += 1;
    await sessionFileRepository.record({
      expiresAt: new Date(uploadedAt.getTime() + 30 * DAY),
      fileId: `file-api-${sessionId.slice(0, 8)}-${recorded}`,
      sessionId,
      uploadedAt,
    });
  }
}

describeWithDatabase("session files", () => {
  beforeEach(async () => {
    await database().query(
      "TRUNCATE conversation_session_files, conversation_session_routes, conversation_sessions, conversation_route_generations, family_memberships, users, families CASCADE",
    );
  });
  afterAll(async () => closeDatabase());

  it("rotates a session whose documents a turn could take past a request's limit", async () => {
    const data = await fixture();
    const first = await turn(data);
    await recordFiles(first.id, 18, NOW);
    expect(await turn(data)).toMatchObject({ id: first.id, rotated: false });

    await recordFiles(first.id, 1, NOW);
    const next = await turn(data);

    expect(next).toMatchObject({ generation: first.generation + 1, rotated: true });
    expect(next.handoff).not.toBeNull();
  });

  it("rotates a session whose oldest document is 29 days old", async () => {
    const data = await fixture();
    const first = await turn(data, new Date(NOW.getTime() - 29 * DAY));
    await recordFiles(first.id, 1, new Date(NOW.getTime() - 29 * DAY));
    // Active the day before: not idle, only the file's age rotates it.
    await turn(data, new Date(NOW.getTime() - DAY));

    const next = await turn(data);

    expect(next).toMatchObject({ rotated: true });
    expect(next.handoff).not.toBeNull();
  });

  // Review of part 2, 4 December 2026: the cleanup marked an expired file of a live session deleted,
  // the count left it out, and the session kept naming a file DeepSeek no longer has.
  it("still rotates a live session whose expired document the cleanup already deleted", async () => {
    const data = await fixture();
    // Uploaded 30.5 days ago, last turn at 28.5 days (too young to rotate), then two quiet days.
    const uploadedAt = new Date(NOW.getTime() - 30.5 * DAY);
    const first = await turn(data, uploadedAt);
    await recordFiles(first.id, 1, uploadedAt);
    expect(await turn(data, new Date(NOW.getTime() - 2 * DAY))).toMatchObject({ id: first.id });
    // As a completed turn records it (`recordTurnCompleted`): the session is not idle.
    await database().query("UPDATE conversation_sessions SET last_activity_at = $2 WHERE id = $1", [
      first.id,
      new Date(NOW.getTime() - 2 * DAY),
    ]);
    for (const fileId of await sessionFileRepository.dueForDeletion(NOW, 10)) {
      await sessionFileRepository.markDeleted(fileId, NOW);
    }

    expect(await turn(data)).toMatchObject({ rotated: true });
  });

  // Review of part 2: the delay doubled in bigint before it was capped and overflowed at 45 attempts,
  // stopping every later pass of the cleanup on that file.
  it("counts a session's documents, deleted ones too, through an index", async () => {
    // Every turn of a session asks this: without an index that covers deleted files the count
    // read the whole table of every session's uploads.
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const plan = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN SELECT count(*) AS count, min(uploaded_at) AS oldest
           FROM conversation_session_files
          WHERE conversation_session_id = '00000000-0000-4000-8000-000000000001'`,
      );
      const text = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
      expect(text).not.toContain("Seq Scan");
      expect(text).toContain("conversation_session_files_by_session");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("keeps retrying a file whose deletion has failed many times, once a day", async () => {
    const data = await fixture();
    const first = await turn(data);
    await recordFiles(first.id, 1, NOW);
    const [fileId] = (
      await database().query<{ provider_file_id: string }>(
        "SELECT provider_file_id FROM conversation_session_files",
      )
    ).rows.map((row) => row.provider_file_id);
    await database().query("UPDATE conversation_session_files SET delete_attempts = 60");

    await sessionFileRepository.markDeleteFailed(fileId!, "AGENT_DOCUMENT_DELETE_FAILED", NOW);

    const state = await database().query<{ next: Date }>(
      "SELECT next_delete_attempt_at AS next FROM conversation_session_files",
    );
    expect(state.rows[0]?.next).toEqual(new Date(NOW.getTime() + DAY));
  });

  it("offers the files of a retired session and expired ones for deletion, retrying failures", async () => {
    const data = await fixture();
    const first = await turn(data);
    await recordFiles(first.id, 1, NOW);
    expect(await sessionFileRepository.dueForDeletion(NOW, 10)).toEqual([]);

    await database().query(
      "UPDATE conversation_sessions SET rotation_requested_at = $2 WHERE id = $1",
      [first.id, NOW],
    );
    const second = await turn(data);
    await recordFiles(second.id, 1, new Date(NOW.getTime() - 31 * DAY));
    const due = await sessionFileRepository.dueForDeletion(NOW, 10);
    expect(due).toHaveLength(2);
    expect(due.some((id) => id.startsWith(`file-api-${first.id.slice(0, 8)}-`))).toBe(true);
    expect(due.some((id) => id.startsWith(`file-api-${second.id.slice(0, 8)}-`))).toBe(true);

    const [retired] = due.filter((id: string) => id.startsWith(`file-api-${first.id.slice(0, 8)}`));
    await sessionFileRepository.markDeleteFailed(retired!, "AGENT_DOCUMENT_DELETE_FAILED", NOW);
    expect(await sessionFileRepository.dueForDeletion(NOW, 10)).not.toContain(retired);
    expect(await sessionFileRepository.dueForDeletion(new Date(NOW.getTime() + DAY), 10)).toContain(
      retired,
    );

    for (const fileId of due) await sessionFileRepository.markDeleted(fileId, NOW);
    expect(await sessionFileRepository.dueForDeletion(new Date(NOW.getTime() + DAY), 10)).toEqual(
      [],
    );
  });
});
