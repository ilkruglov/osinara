/**
 * The controller's SQL that ends a rolled-back update (database.sh `mark_rolled_back_proposal`,
 * plan 2026-12-08-product-fixes), run against PostgreSQL as the controller sends it.
 *
 * Constructs covered:
 * - A restored `deploying` row, its lease long expired, ends as `failed` with
 *   `DEPLOY_RELEASE_ROLLED_BACK`, within every constraint of the table.
 * - Another release's row is left alone.
 */
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../database.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
// The test truncates families and users: never against a database that is not a test one.
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

/** The SQL the controller sends, with psql's variable in place of `:'target_version'`. */
function controllerSql(): string {
  const scripts = fileURLToPath(new URL("../../../scripts/production-deploy/", import.meta.url));
  // The function sends psql's own output to /dev/null; the stub hands the SQL out on stderr.
  const sql = spawnSync(
    "bash",
    [
      "-c",
      `source "${scripts}common.sh"; source "${scripts}database.sh"
       psql_current() { cat >&2; }
       mark_rolled_back_proposal 1.8.76`,
    ],
    { encoding: "utf8" },
  ).stderr;
  if (!sql.includes("UPDATE software_update_proposals")) throw new Error("No controller SQL");
  return sql.replace(":'target_version'", "$1");
}

async function deployingProposal(familyId: string, ownerId: string, version: string) {
  const hex = (bytes: number) => randomBytes(bytes).toString("hex");
  await database().query(
    `INSERT INTO software_update_proposals
       (family_id, expected_owner_user_id, expected_owner_telegram_user_id, target_version,
        release_url, manifest, callback_token_hash, status, telegram_chat_id, telegram_chat_type,
        telegram_message_id, decision_id, decision_callback_query_id, decided_at, pending_at,
        deployment_lease_token, deployment_lease_expires_at, deployment_started_at)
     VALUES ($1, $2, '101', $3, $4, $5::jsonb, $6, 'deploying', '101', 'private', $7, $8, $9,
             now() - interval '2 days', now() - interval '2 days', $10,
             now() - interval '1 day', now() - interval '1 day 1 hour')`,
    [
      familyId,
      ownerId,
      version,
      `https://github.com/ilkruglov/osinara/releases/tag/v${version}`,
      JSON.stringify({
        commitSha: hex(20),
        composeSha256: hex(32),
        images: {},
        schemaVersion: 1,
        version,
      }),
      hex(32),
      Math.floor(Math.random() * 1_000_000) + 1,
      randomUUID(),
      `callback-${version}`,
      randomUUID(),
    ],
  );
}

describeWithDatabase("rolled-back update", () => {
  beforeEach(async () => {
    await database().query(
      "TRUNCATE software_update_proposals, family_memberships, users, families CASCADE",
    );
  });

  afterAll(async () => closeDatabase());

  it("ends the restored deploying row as failed, whatever its lease", async () => {
    const family = await database().query<{ id: string }>(
      "INSERT INTO families (name) VALUES ('Семья') RETURNING id",
    );
    const owner = await database().query<{ id: string }>(
      "INSERT INTO users (telegram_user_id, display_name) VALUES ('101', 'Владелец') RETURNING id",
    );
    await deployingProposal(family.rows[0]!.id, owner.rows[0]!.id, "1.8.76");
    await deployingProposal(family.rows[0]!.id, owner.rows[0]!.id, "1.8.77");

    await database().query(controllerSql(), ["1.8.76"]);

    const rows = await database().query<{
      lease: string | null;
      result_error_code: string | null;
      status: string;
      target_version: string;
    }>(
      `SELECT target_version, status, result_error_code, deployment_lease_token::text AS lease
       FROM software_update_proposals ORDER BY target_version`,
    );
    expect(rows.rows).toEqual([
      {
        lease: null,
        result_error_code: "DEPLOY_RELEASE_ROLLED_BACK",
        status: "failed",
        target_version: "1.8.76",
      },
      expect.objectContaining({ status: "deploying", target_version: "1.8.77" }),
    ]);
  });
});
