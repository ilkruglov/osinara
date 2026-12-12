/**
 * Family repository checks against PostgreSQL.
 *
 * Constructs covered:
 * - `isLivePersonalMember`: the membership it proves stays until the caller's transaction ends, so
 *   a removal of that member waits for a personal write already under way instead of confirming
 *   while the write still lands; after the removal the check refuses.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "./database.js";
import { isLivePersonalMember } from "./family-repository-checks.js";
import type { MemoryAuthorization } from "./memory-context.js";
import { createMainAgentMemoryFixture } from "./memory-agent-write.integration-fixtures.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
// The tests truncate tables: never against a database that is not a test one.
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

describeWithDatabase("isLivePersonalMember", () => {
  let auth: MemoryAuthorization;
  let userId: string;

  beforeEach(async () => {
    await database().query("TRUNCATE users, families CASCADE");
    const fixture = await createMainAgentMemoryFixture();
    userId = fixture.userId;
    // The same person in their private chat.
    auth = { ...fixture.auth, groupId: null, role: "member", scopes: ["personal", "family"] };
  });

  afterAll(closeDatabase);

  const remove = "DELETE FROM family_memberships WHERE family_id = $1 AND user_id = $2";

  it("holds the membership until the transaction that checked it ends", async () => {
    const writer = await database().connect();
    const remover = await database().connect();
    try {
      await writer.query("BEGIN");
      await expect(isLivePersonalMember(writer, auth, userId)).resolves.toBe(true);

      await remover.query("BEGIN");
      await remover.query("SET LOCAL lock_timeout = '200ms'");
      await expect(remover.query(remove, [auth.familyId, userId])).rejects.toMatchObject({
        code: "55P03",
      });
      await remover.query("ROLLBACK");

      await writer.query("COMMIT");
      await remover.query(remove, [auth.familyId, userId]);
      await expect(isLivePersonalMember(writer, auth, userId)).resolves.toBe(false);
    } finally {
      await writer.query("ROLLBACK").catch(() => undefined);
      await remover.query("ROLLBACK").catch(() => undefined);
      writer.release();
      remover.release();
    }
  });
});
