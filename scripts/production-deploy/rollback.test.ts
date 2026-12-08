/**
 * Rollback to the backup of the last update: the functions of backup.sh and database.sh (plan
 * 2026-12-08-product-fixes), run in bash with docker and Compose stubbed.
 *
 * Constructs covered:
 * - `select_rollback_backup`: the newest deploy backup, the release it was taken before, and the
 *   backup an interrupted rollback named even when a newer one exists; a backup already rolled back
 *   to is refused, and so is a journal naming no backup or phase.
 * - `verify_rollback_backup`: a missing file, a changed byte or a Compose file that does not say
 *   which volumes it has stops it before any change.
 * - `require_rollback_images`: a local image is used, a missing one pulled, an unavailable one stops.
 * - `restore_durable_volumes`: each archived volume is emptied, then unpacked.
 * - `restore_release_files`: the five files come back with their modes.
 * - `restore_rollback_databases`: each database is dropped, created and restored, Workflow as its
 *   own role.
 * - `retire_rolled_back_release`: only the images no other release uses go, then the directory.
 * - `halt_rollback_services`: everything but PostgreSQL is stopped.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { backup, base, FILES, removeCreated, run, SCRIPTS } from "./rollback.test-fixtures.js";

afterEach(removeCreated);

const SHOW =
  'echo "PICKED ${ROLLBACK_BACKUP_DIR##*/} ${ROLLBACK_TO_VERSION} ${ROLLBACK_FROM_VERSION} ${ROLLBACK_APP_IMAGE}"';

describe("rollback", () => {
  it("picks the newest backup and the release it was taken before", () => {
    const dir = base();
    backup(dir, "20261201T100000Z-to-v1.8.74", "1.8.73");
    backup(dir, "20261205T100000Z-to-v1.8.75", "1.8.74");

    const { out } = run(dir, `select_rollback_backup; ${SHOW}`);

    expect(out).toContain(
      `PICKED 20261205T100000Z-to-v1.8.75 1.8.74 1.8.75 ghcr.io/x/app@sha256:${"a".repeat(64)}`,
    );
  });

  it("keeps the backup an interrupted rollback named, and refuses one already rolled back to", () => {
    const dir = base();
    backup(dir, "20261201T100000Z-to-v1.8.74", "1.8.73");
    backup(dir, "20261205T100000Z-to-v1.8.75", "1.8.74", { "rolled-back": "done" });
    writeFileSync(join(dir, "rollback-in-progress"), "20261201T100000Z-to-v1.8.74\nrestoring\n");

    expect(run(dir, `select_rollback_backup; ${SHOW}`).out).toContain(
      "PICKED 20261201T100000Z-to-v1.8.74 1.8.73",
    );

    const fresh = base();
    backup(fresh, "20261205T100000Z-to-v1.8.75", "1.8.74", { "rolled-back": "done" });
    const refused = run(fresh, "select_rollback_backup").out;
    expect(refused).toContain("FAIL ROLLBACK_ALREADY_DONE");
    expect(refused).not.toContain("STATUS 0");

    for (const journal of ["20261205T100000Z-to-v1.8.75\nhalfway\n", "../etc\nrestoring\n"]) {
      writeFileSync(join(dir, "rollback-in-progress"), journal);
      expect(run(dir, "select_rollback_backup").out).toContain("FAIL ROLLBACK_JOURNAL_INVALID");
    }
  });

  it("stops on a missing or changed file before anything changes", () => {
    const dir = base();
    const named = backup(dir, "20261205T100000Z-to-v1.8.75", "1.8.74");
    writeFileSync(join(named, "postgres.dump"), "changed");

    expect(run(dir, "select_rollback_backup; verify_rollback_backup").out).toContain(
      "FAIL ROLLBACK_BACKUP_CORRUPT",
    );

    // A file gone together with its line passes the checksums; the set check catches it.
    for (const left of ["workflow-postgres.dump", "osinara-production-workspace-data.tar.gz"]) {
      const missing = base();
      const incomplete = backup(missing, "20261205T100000Z-to-v1.8.75", "1.8.74");
      spawnSync("rm", [join(incomplete, left)]);
      const sums = readFileSync(join(incomplete, "SHA256SUMS"), "utf8")
        .split("\n")
        .filter((line) => !line.endsWith(`  ${left}`))
        .join("\n");
      writeFileSync(join(incomplete, "SHA256SUMS"), sums);
      expect(run(missing, "select_rollback_backup; verify_rollback_backup").out).toContain(
        "FAIL ROLLBACK_BACKUP_INCOMPLETE",
      );
    }

    // A Compose file whose volumes cannot be read restores no volume silently: it stops. So does
    // one that declares none: every deploy backup has at least one volume.
    for (const compose of [{ volumes: ["workspace-data"] }, null, { volumes: {} }]) {
      const unreadable = base();
      backup(unreadable, "20261205T100000Z-to-v1.8.75", "1.8.74", {
        "compose.installation.json": JSON.stringify(compose),
      });
      expect(run(unreadable, "select_rollback_backup; verify_rollback_backup").out).toContain(
        "FAIL ROLLBACK_BACKUP_INVALID",
      );
    }
  });

  it("uses a local image, pulls a missing one and stops when it cannot get it", () => {
    const dir = base();
    backup(dir, "20261205T100000Z-to-v1.8.75", "1.8.74");
    const pulled = run(
      dir,
      "select_rollback_backup; require_rollback_images",
      'docker() { echo "DOCKER $*" >> "$BASE_DIR/calls"; [[ "$1 $2" != "image inspect" || "$3" == *app* ]]; }',
    );
    expect(pulled.calls).toContain("DOCKER pull --quiet ghcr.io/x/edge@sha256:e");
    expect(pulled.calls).not.toContain("DOCKER pull --quiet ghcr.io/x/app");
    expect(pulled.out).toContain("STATUS 0");

    const unavailable = run(
      dir,
      "select_rollback_backup; require_rollback_images",
      'docker() { echo "DOCKER $*" >> "$BASE_DIR/calls"; return 1; }',
    );
    expect(unavailable.out).toContain("FAIL ROLLBACK_IMAGES_UNAVAILABLE");
  });

  it("empties each checked volume before unpacking it, and no other", () => {
    const dir = base();
    backup(dir, "20261205T100000Z-to-v1.8.75", "1.8.74");

    const named = join(dir, "backups", "20261205T100000Z-to-v1.8.75");
    writeFileSync(join(named, "osinara-production-tool-environments.tar.gz"), "not listed");

    const { calls } = run(
      dir,
      "select_rollback_backup; verify_rollback_backup; restore_durable_volumes",
    );

    expect(calls).not.toContain("osinara-production-tool-environments");
    expect(calls).toContain("--volume osinara-production-workspace-data:/data");
    expect(calls).toContain("find /data -mindepth 1 -delete && tar -xzf");
    expect(calls).toContain("osinara-production-workspace-data.tar.gz");
  });

  it("puts the five release files back with their modes", () => {
    const dir = base();
    backup(dir, "20261205T100000Z-to-v1.8.75", "1.8.74");

    const { out } = run(dir, "select_rollback_backup; restore_release_files");

    expect(out).toContain("STATUS 0");
    for (const file of FILES) {
      expect(statSync(join(dir, file)).mode & 0o777).toBe(file.endsWith("env") ? 0o600 : 0o644);
    }
    expect(readFileSync(join(dir, "release.env"), "utf8")).toBe("OSINARA_APP_IMAGE=x\n");
  });

  it("removes only the images no other release uses, then the release taken back", () => {
    const dir = base();
    const image = (name: string) => `ghcr.io/ilkruglov/osinara-${name}@sha256:${"b".repeat(64)}`;
    const env = (refs: Record<string, string>) =>
      Object.entries(refs)
        .map(([key, value]) => `${key}=${value}\n`)
        .join("");
    for (const [version, refs] of Object.entries<Record<string, string>>({
      "1.8.73": { OSINARA_EDGE_IMAGE: image("edge-old") },
      "1.8.75": {
        OSINARA_APP_IMAGE: image("app-new"),
        OSINARA_EDGE_IMAGE: image("edge-old"),
        OSINARA_SANDBOX_RUNNER_IMAGE: image("runner"),
      },
    })) {
      mkdirSync(join(dir, "releases", `v${version}`), { recursive: true });
      writeFileSync(join(dir, "releases", `v${version}`, "release.env"), env(refs));
    }
    writeFileSync(join(dir, "release.env"), env({ OSINARA_SANDBOX_RUNNER_IMAGE: image("runner") }));
    const common = readFileSync(join(SCRIPTS, "common.sh"), "utf8");
    const variables = common.slice(
      common.indexOf("readonly RELEASE_IMAGE_VARIABLES=("),
      common.indexOf(")\n", common.indexOf("readonly RELEASE_IMAGE_VARIABLES=(")) + 1,
    );

    const { calls, out } = run(
      dir,
      "ROLLBACK_FROM_VERSION=1.8.75; ROLLBACK_TO_VERSION=1.8.74; retire_rolled_back_release",
      "",
      `RELEASES_DIR="$BASE_DIR/releases"; GLOBAL_RELEASE_ENV="$BASE_DIR/release.env"
      ${variables}
      source ${JSON.stringify(join(SCRIPTS, "release.sh"))}`,
    );

    expect(out).toContain("STATUS 0");
    expect(calls.match(/DOCKER image rm .*/gu)).toEqual([`DOCKER image rm ${image("app-new")}`]);
    expect(() => statSync(join(dir, "releases", "v1.8.75"))).toThrow();
    expect(statSync(join(dir, "releases", "v1.8.73")).isDirectory()).toBe(true);
  });

  it("stops everything but PostgreSQL after a failed rollback", () => {
    const dir = base();

    const { calls, out } = run(
      dir,
      "halt_rollback_services",
      "",
      `compose_current() {
        echo "COMPOSE $*" >> "$BASE_DIR/calls"
        [[ "$1 $2" != "config --services" ]] || printf 'postgres\nagent\nedge\n'
      }`,
    );

    expect(out).toContain("STATUS 0");
    expect(calls).toContain("COMPOSE stop agent edge\n");
  });

  it("recreates each database before restoring it, Workflow as its own role", () => {
    const dir = base();
    const named = backup(dir, "20261205T100000Z-to-v1.8.75", "1.8.74");

    const { calls } = run(dir, `restore_rollback_databases ${JSON.stringify(named)}`);
    const lines = calls.trim().split("\n");

    expect(lines[0]).toContain("DROP DATABASE IF EXISTS osinara WITH (FORCE)");
    expect(lines[0]).toContain("CREATE DATABASE osinara OWNER osinara");
    expect(lines[1]).toContain("pg_restore --username osinara --dbname osinara --no-owner");
    expect(lines[2]).toContain("CREATE DATABASE osinara_workflow OWNER osinara_workflow");
    expect(lines[3]).toContain("--dbname osinara_workflow --role osinara_workflow");
  });
});
