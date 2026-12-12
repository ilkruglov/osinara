/**
 * Production-ledger memory upgrade integration test.
 *
 * Key constructs:
 * - `V0101_LEDGER`: exact production v0.10.1 migration names through release number 048.
 * - `MEMORY_RELEASE_MIGRATIONS`: memory migrations through the main-agent ownership cutover.
 * - `POST_V0101_MIGRATIONS`: every current migration the production-ledger fixture must apply.
 * - `runMigrationRunner`: executes the real migration entrypoint against an isolated test schema.
 * - Upgrade scenario: verifies ledger delta, unique purposes, R0-R7 objects, and review recovery.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { closeDatabase, database } from "./database.js";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" ? describe : describe.skip;
const TEST_SCHEMA = "test_memory_upgrade_ledger";
const MIGRATION_FILE_PATTERN = /^\d{3}_.+\.sql$/u;
const execFileAsync = promisify(execFile);

const V0101_LEDGER = [
  "001_initial.sql",
  "002_invitations.sql",
  "002_routine_observations.sql",
  "003_telegram_group_journal.sql",
  "004_external_group_tool_policy.sql",
  "005_telegram_durable_ingress.sql",
  "006_hybrid_memory.sql",
  "007_memory_exports.sql",
  "008_e5_memory_embedding_chunks.sql",
  "009_reminders.sql",
  "010_google_calendar_integration.sql",
  "012_task_overdue_and_shopping_lists.sql",
  "013_sessions_and_workspaces.sql",
  "014_workspace_file_deliveries.sql",
  "015_filesystem_first_workspaces.sql",
  "016_remove_workspace_file_tool_allowlists.sql",
  "017_remove_shopping_and_routine_subsystems.sql",
  "018_telegram_hitl_approvals.sql",
  "019_remove_document_parser.sql",
  "020_reject_external_media_ingress.sql",
  "021_tombstone_ignored_telegram_media.sql",
  "022_remove_legacy_group_media_payloads.sql",
  "023_software_updates.sql",
  "024_google_workspace_integration.sql",
  "025_native_gws_workspace_profiles.sql",
  "026_native_gws_workspace_constraints.sql",
  "027_remove_google_workspace_api_proxy_operations.sql",
  "028_remove_tasks.sql",
  "029_agent_schedules.sql",
  "030_proactive_delivery_history.sql",
  "031_lazy_family_attachments.sql",
  "032_normalize_group_journal_forum_topics.sql",
  "033_unified_telegram_group_timeline.sql",
  "034_durable_group_session_context.sql",
  "035_semantic_telegram_approvals.sql",
  "036_agent_timeline_attachments.sql",
  "037_repair_delivered_agent_schedule_runs.sql",
  "038_clear_group_session_cursors_on_retirement.sql",
  "039_external_group_owner_only_mode.sql",
  "040_restrict_owner_only_to_external_groups.sql",
  "041_consolidate_external_group_type.sql",
  "042_canonical_group_task_sessions.sql",
  "043_reply_attachment_source.sql",
  "044_telegram_group_skill_allowlist.sql",
  "045_memory_operation_provenance.sql",
  "046_invitation_delivery_attempts.sql",
  "047_remove_external_web_search_grants.sql",
  "048_oauth_authorization_delivery_state.sql",
] as const;

const MEMORY_RELEASE_MIGRATIONS = [
  "049_opaque_memory_refs.sql",
  "050_russian_memory_retrieval.sql",
  "051_r2a_provenance_extraction_foundation.sql",
  "052_r3_verified_profiles.sql",
  "053_r4_r5_claim_consolidation.sql",
  "054_r6_r7_memory_threads.sql",
  "055_memory_reliability_barriers.sql",
  "056_profile_projection_notice_delivery.sql",
  "057_repair_memory_extraction_sequence_ranges.sql",
  "058_scope_eve_turn_identity.sql",
  "059_main_agent_owned_memory.sql",
  "060_memory_thread_creation_attempts.sql",
  "061_private_memory_thread_notices.sql",
] as const;

const POST_V0101_MIGRATIONS = [
  ...MEMORY_RELEASE_MIGRATIONS,
  "062_external_agent_schedule_scopes.sql",
  "063_external_group_agent_schedules.sql",
  "064_turn_bound_memory_subjects.sql",
  "065_eve_032_session_storage_cutover.sql",
  "066_turn_bound_memory_delta_sources.sql",
  "067_durable_memory_review_batches.sql",
  "068_memory_review_recovery.sql",
  "069_memory_review_sandbox_recovery.sql",
  "070_memory_review_agent_collision_recovery.sql",
  "071_chat_communication_preferences.sql",
  "072_memory_review_local_queue_recovery.sql",
  "073_eve_terminal_stream_retention.sql",
  "074_memory_review_empty_response_recovery.sql",
  "075_telegram_channel_senders.sql",
  "076_telegram_hitl_approval_timeout.sql",
  "077_image_generation_operations.sql",
  "078_memory_soft_delete.sql",
  "079_memory_review_source_binding_recovery.sql",
  "080_remove_personal_memory_review_artifacts.sql",
  "081_telegram_progress_notices.sql",
  "082_telegram_chat_reaction_policies.sql",
  "083_remove_group_skill_allowlist.sql",
  "084_idle_memory_review.sql",
  "085_profile_view_attribute.sql",
  "086_authored_skills.sql",
  "087_authored_skill_description_length.sql",
  "088_memory_context_exposures.sql",
  "089_telegram_hitl_batched_approvals.sql",
  "090_timeline_bot_participants.sql",
  "091_memory_review_bot_source_recovery.sql",
  "092_memory_review_bot_source_recovery_session.sql",
  "093_memory_review_bot_source_recovery_token.sql",
  "094_agent_improvement_items.sql",
  "095_authored_skill_loop.sql",
  "096_memory_review_skipped_status.sql",
  "097_memory_review_skipped_terminal.sql",
  "098_memory_review_heal_stuck_lanes.sql",
  "099_owner_health_digests.sql",
  "100_hitl_approval_turn_source.sql",
  "101_session_cleanup_retry.sql",
  "102_workspace_delivery_turn.sql",
  "103_schedule_recurrence_periods.sql",
  "104_workspace_delivery_reservations.sql",
  "105_authored_skill_evidence.sql",
  "106_memory_use_signals.sql",
  "107_skill_experiments.sql",
  "108_skill_scenario_contracts.sql",
  "109_browser_task_runs.sql",
  "110_software_update_release_url.sql",
  "111_browser_task_confirming_and_profiles.sql",
  "112_browser_looks.sql",
  "113_owner_balance_alerts.sql",
  "114_shopping_items.sql",
  "115_lavka_delivery_points.sql",
  "116_hitl_approval_turn_attributes.sql",
  "117_telegram_turn_interjections.sql",
  "118_lavka_operations.sql",
  "119_turn_interjection_steps.sql",
  "120_drop_group_skill_allowlist.sql",
  "121_telegram_ingress_stall_alert.sql",
  "122_telegram_group_message_sender_tag.sql",
  "123_berta_memory_embeddings.sql",
  "124_drop_embedding_jobs_of_hidden_records.sql",
  "125_telegram_group_memory_review.sql",
  "126_rechunk_memory_embeddings.sql",
  "127_claim_evidence_attach_time_checks.sql",
  "128_telegram_ingress_completed_index.sql",
  "129_backfill_use_reinforcement.sql",
  "130_participant_username_snapshot.sql",
  "131_memory_chat_owner_title.sql",
  "132_turn_evaluations.sql",
  "133_reply_gate.sql",
  "134_session_handoff.sql",
  "135_memory_ft86_logist_username.sql",
  "136_image_generation_provider_job.sql",
  "137_disruptim_rich_post_backfill.sql",
  "138_telegram_chat_reachability.sql",
  "139_yandex_taxi_operations.sql",
  "140_order_watches.sql",
  "141_workspace_widget_deliveries.sql",
  "142_whisper_session_kind.sql",
  "143_deploy_turn_pause.sql",
  "144_whisper_placeholders.sql",
  "145_health_journal.sql",
  "146_health_journal_mode.sql",
  "147_person_cards.sql",
  "148_journal_reference_indexes.sql",
  "149_memory_review_context_floor.sql",
  "150_journal_source_delete_cascade.sql",
  "151_drop_journal_retention_index.sql",
  "152_person_card_builds_without_paid_failures.sql",
  "153_person_card_cleanup_returned.sql",
  "154_person_card_cleanup_dropped.sql",
  "155_claim_evidence_recorded_by.sql",
  "156_conversation_participant_label_key.sql",
  "157_claim_evidence_recorded_by_backfill.sql",
  "158_workspace_operations_by_workspace.sql",
  "159_telegram_ingress_series_addressed.sql",
  "160_conversation_session_files.sql",
  "161_telegram_group_join_notices.sql",
  "162_telegram_turn_address.sql",
  "163_session_files_session_index.sql",
] as const;

const EXPECTED_R0_R7_TABLES = [
  "memory_item_refs",
  "application_conversations",
  "claim_evidence",
  "memory_extraction_batches",
  "profile_subjects",
  "profile_views",
  "external_profile_projection_policies",
  "claim_relations",
  "claim_conflicts",
  "memory_consolidation_jobs",
  "memory_projects",
  "memory_threads",
  "memory_thread_entries",
  "memory_turn_source_sets",
  "memory_turn_sources",
  "memory_review_lanes",
  "memory_review_batches",
  "memory_review_batch_sources",
  "memory_review_owner_alerts",
  "memory_thread_briefs",
  "memory_extraction_retention_holds",
  "memory_extraction_gaps",
  "telegram_final_deliveries",
  "memory_thread_brief_jobs",
  "memory_thread_creation_attempts",
] as const;

function testDatabaseUrlForSchema(): string {
  const value = process.env.DATABASE_URL;
  if (!value || !new URL(value).pathname.endsWith("_test")) {
    throw new Error(
      "AGENT_TEST_DATABASE_UNSAFE: Для upgrade integration-теста нужна отдельная БД *_test",
    );
  }

  // PostgreSQL applies this only to the child connection, keeping every DDL statement out of public.
  const url = new URL(value);
  url.searchParams.set("options", `-c search_path=${TEST_SCHEMA},public`);
  return url.toString();
}

/** The runner's `MIGRATION_NOTICE` lines. */
async function runMigrationRunner(): Promise<unknown[]> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--experimental-strip-types", "scripts/migrate.ts"],
    { cwd: resolve("."), env: { ...process.env, DATABASE_URL: testDatabaseUrlForSchema() } },
  );
  return stdout
    .split("\n")
    .filter((line) => line.includes('"MIGRATION_NOTICE"'))
    .map((line): unknown => JSON.parse(line));
}

describeWithDatabase("v0.10.1 production ledger upgrade to current memory migrations", () => {
  afterAll(closeDatabase);

  it("applies only the renumbered memory release once and creates the R0-R7 schema", async () => {
    const client = await database().connect();
    try {
      await client.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
      await client.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
      await client.query(`SET search_path TO ${TEST_SCHEMA}, public`);

      // Reconstruct the exact shipped schema and ledger rather than approximating it with fixtures.
      for (const name of V0101_LEDGER) {
        await client.query(await readFile(resolve("migrations", name), "utf8"));
      }
      await client.query(`
        CREATE TABLE schema_migrations (
          name text PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await client.query("INSERT INTO schema_migrations (name) SELECT unnest($1::text[])", [
        [...V0101_LEDGER],
      ]);
      await client.query(
        "INSERT INTO families (id, name) VALUES ('00000000-0000-4000-8000-000000000083', 'Legacy skill')",
      );
      await client.query(`
        INSERT INTO telegram_groups
          (family_id, telegram_chat_id, title, type, message_mode, skill_allowlist)
        VALUES
          ('00000000-0000-4000-8000-000000000083', '-100083', 'Legacy skill',
           'external', 'addressed_only', ARRAY['pohuy'])
      `);

      // Filesystem identity is part of the upgrade contract: an old and renamed memory file must not coexist.
      const migrationNames = (await readdir(resolve("migrations")))
        .filter((name) => MIGRATION_FILE_PATTERN.test(name))
        .sort();
      const migrationPurposes = migrationNames.map((name) => name.replace(/^\d{3}_/u, ""));
      expect(new Set(migrationPurposes).size).toBe(migrationPurposes.length);
      expect(migrationNames.filter((name) => name >= "049_" && name < "062_")).toEqual(
        MEMORY_RELEASE_MIGRATIONS,
      );

      const before = await client.query<{ name: string }>(
        "SELECT name FROM schema_migrations ORDER BY name",
      );
      expect(before.rows.map(({ name }) => name)).toEqual(V0101_LEDGER);
      const namesBefore = new Set(before.rows.map(({ name }) => name));
      expect(migrationNames.filter((name) => !namesBefore.has(name))).toEqual(
        POST_V0101_MIGRATIONS,
      );

      const notices = await runMigrationRunner();
      // A data migration's counts reach the log under its name once it committed (review of the
      // fixes, 23 November 2026).
      expect(notices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ migration: "153_person_card_cleanup_returned.sql" }),
          expect.objectContaining({ migration: "157_claim_evidence_recorded_by_backfill.sql" }),
        ]),
      );
      expect(notices).not.toContainEqual(expect.objectContaining({ rolledBack: true }));
      // The ledger's own «already exists, skipping» is no migration's.
      for (const notice of notices) {
        expect(notice).toMatchObject({ migration: expect.stringMatching(/^\d{3}_.+\.sql$/u) });
      }

      // The ledger delta proves the real runner skipped all shipped migrations and applied the rest once.
      const after = await client.query<{ name: string }>(
        "SELECT name FROM schema_migrations ORDER BY name",
      );
      expect(after.rows.map(({ name }) => name).filter((name) => !namesBefore.has(name))).toEqual(
        POST_V0101_MIGRATIONS,
      );
      expect(after.rows).toHaveLength(V0101_LEDGER.length + POST_V0101_MIGRATIONS.length);
      // A legacy grant was cleared by 083 and the column dropped by 120; the group itself survives.
      await expect(
        client.query("SELECT 1 FROM telegram_groups WHERE telegram_chat_id = '-100083'"),
      ).resolves.toMatchObject({ rowCount: 1 });
      await expect(
        client.query(
          `SELECT 1 FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'telegram_groups' AND column_name = 'skill_allowlist'`,
          [TEST_SCHEMA],
        ),
      ).resolves.toMatchObject({ rowCount: 0 });

      // Representative authoritative and projection objects prove every R0-R7 migration took effect.
      for (const table of EXPECTED_R0_R7_TABLES) {
        const object = await client.query<{ relation: string | null }>(
          "SELECT to_regclass($1)::text AS relation",
          [`${TEST_SCHEMA}.${table}`],
        );
        expect(object.rows[0]?.relation).not.toBeNull();
      }
      await expect(
        client.query(`SELECT russian_search_vector FROM memory_items LIMIT 0`),
      ).resolves.toBeDefined();
      await expect(
        client.query(`SELECT delivery_status FROM external_profile_projection_notices LIMIT 0`),
      ).resolves.toBeDefined();
      await expect(
        client.query(
          `SELECT recovery_attempts, last_recovery_diagnostic_code, last_recovered_at
           FROM memory_review_batches LIMIT 0`,
        ),
      ).resolves.toBeDefined();
      // The person card release: the paid-failure flag and the cleanup journal are gone, the
      // participant's label and the evidence origin are there.
      const columns = async (table: string) =>
        (
          await client.query<{ column_name: string }>(
            `SELECT column_name FROM information_schema.columns
             WHERE table_schema = $1 AND table_name = $2`,
            [TEST_SCHEMA, table],
          )
        ).rows.map(({ column_name }) => column_name);
      expect(await columns("person_card_builds")).toContain("id");
      expect(await columns("person_card_builds")).not.toContain("possibly_paid");
      expect(await columns("person_card_builds")).not.toContain("cleaned_records");
      expect(await columns("person_card_cleanups")).toEqual([]);
      expect(await columns("conversation_participants")).toContain("label_key");
      // The label holder is an index lookup, not a scan of the partition (1 000 participants, 150
      // label sources: 383 ms → 1.9 ms).
      const labelIndex = await client.query<{ indexdef: string }>(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = $2",
        [TEST_SCHEMA, "conversation_participants_label_key"],
      );
      expect(labelIndex.rows[0]?.indexdef).toContain("(family_id, scope_partition_key, label_key)");
      expect(await columns("claim_evidence")).toContain("recorded_by");
    } finally {
      try {
        await client.query("RESET search_path");
        await client.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
      } finally {
        client.release();
      }
    }
    // Replays every shipped migration file and then the runner: about five seconds on a laptop.
  }, 60_000);
});
