/**
 * Rollback against a real PostgreSQL and a real Docker volume (plan 2026-12-08-product-fixes): the
 * controller's own backup and restore functions, with only `compose_current exec -T postgres` mapped
 * to `docker exec` on a throwaway container. Manual: `RUN_ROLLBACK_DOCKER_TEST=true npx vitest run
 * scripts/production-deploy/rollback-docker.e2e.test.ts` (needs Docker and the pgvector image).
 *
 * Constructs covered:
 * - `create_postgres_backup` and `backup_volume` take the release as it was; `restore_rollback_databases`
 *   brings both databases back exactly: rows and tables of the newer release are gone, the Workflow
 *   database is owned by and readable for its own role; `restore_durable_volumes` leaves only the
 *   files the backup had.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPTS = import.meta.dirname;
const IMAGE = "pgvector/pgvector:pg17";
const describeWithDocker =
  process.env.RUN_ROLLBACK_DOCKER_TEST === "true" ? describe : describe.skip;

function bash(script: string) {
  const result = spawnSync("bash", ["-c", script], { encoding: "utf8", timeout: 240_000 });
  return { out: `${result.stdout}${result.stderr}`, status: result.status };
}

describeWithDocker("rollback with real PostgreSQL and a Docker volume", () => {
  it("brings both databases and the volume back to the backup exactly", () => {
    const id = randomBytes(4).toString("hex");
    const container = `osinara-rollback-e2e-${id}`;
    const volume = `osinara-rollback-e2e-${id}`;
    const base = mkdtempSync(join(tmpdir(), "osinara-rollback-e2e-"));
    const script = `
      set -Eeuo pipefail
      trap 'echo "STATUS $?"; exit 0' ERR
      BASE_DIR=${JSON.stringify(base)}; BACKUPS_DIR="$BASE_DIR/backups"; mkdir -p "$BACKUPS_DIR"
      CONTAINER=${container}; VOLUME=${volume}; APP_IMAGE=${IMAGE}
      fail() { echo "FAIL $1 $2"; return 1; }
      log_event() { echo "EVENT $1"; }
      source ${JSON.stringify(join(SCRIPTS, "backup.sh"))}
      source ${JSON.stringify(join(SCRIPTS, "database.sh"))}
      # The controller's Compose call, mapped to the throwaway container.
      compose_current() {
        [[ "$1 $2 $3" == "exec -T postgres" ]] || { echo "UNEXPECTED $*"; return 1; }
        shift 3
        docker exec -i "$CONTAINER" "$@"
      }
      sql() { docker exec -i "$CONTAINER" psql -X -q -v ON_ERROR_STOP=1 -At "$@"; }

      docker run -d --name "$CONTAINER" -e POSTGRES_USER=osinara -e POSTGRES_PASSWORD=x \\
        -e POSTGRES_DB=osinara "$APP_IMAGE" >/dev/null
      for _ in $(seq 1 60); do
        docker exec "$CONTAINER" pg_isready -U osinara -d osinara >/dev/null 2>&1 && break
        sleep 1
      done
      sleep 2

      # The release before the update.
      sql -U osinara -d osinara -c "CREATE EXTENSION vector; CREATE EXTENSION pg_trgm;
        CREATE TABLE people (name text); INSERT INTO people VALUES ('before');"
      sql -U osinara -d postgres -c "CREATE ROLE osinara_workflow LOGIN PASSWORD 'w'"
      sql -U osinara -d postgres -c "CREATE DATABASE osinara_workflow OWNER osinara_workflow"
      sql -U osinara -d osinara_workflow -c "SET ROLE osinara_workflow;
        CREATE TABLE runs (id int); INSERT INTO runs VALUES (1);"
      docker volume create "$VOLUME" >/dev/null
      docker run --rm -v "$VOLUME:/data" "$APP_IMAGE" sh -c 'echo before > /data/kept.txt'

      # The backup, as the deploy takes it.
      create_postgres_backup
      backup_volume "$VOLUME"
      backup_dir="$BACKUP_TEMP_DIR"

      # What the newer release wrote.
      sql -U osinara -d osinara -c "INSERT INTO people VALUES ('after'); CREATE TABLE new_in_n (x int);"
      sql -U osinara -d osinara_workflow -c "SET ROLE osinara_workflow;
        INSERT INTO runs VALUES (2); CREATE TABLE wf_new (x int);"
      docker run --rm -v "$VOLUME:/data" "$APP_IMAGE" sh -c 'echo after > /data/new.txt; echo after > /data/kept.txt'

      # The rollback.
      ROLLBACK_BACKUP_DIR="$backup_dir"; ROLLBACK_APP_IMAGE="$APP_IMAGE"; ROLLBACK_VOLUMES=("$VOLUME")
      restore_rollback_databases "$backup_dir"
      restore_durable_volumes

      echo "PEOPLE $(sql -U osinara -d osinara -c "SELECT string_agg(name, ',' ORDER BY name) FROM people")"
      echo "NEW_TABLE $(sql -U osinara -d osinara -c "SELECT to_regclass('public.new_in_n') IS NOT NULL")"
      echo "VECTOR $(sql -U osinara -d osinara -c "SELECT count(*) FROM pg_extension WHERE extname = 'vector'")"
      echo "RUNS $(sql -U osinara -d osinara_workflow -c "SELECT string_agg(id::text, ',' ORDER BY id) FROM runs")"
      echo "WF_NEW $(sql -U osinara -d osinara_workflow -c "SELECT to_regclass('public.wf_new') IS NOT NULL")"
      echo "WF_OWNER $(sql -U osinara -d osinara_workflow -c "SELECT tableowner FROM pg_tables WHERE tablename = 'runs'")"
      echo "WF_READ $(docker exec -i -e PGPASSWORD=w "$CONTAINER" psql -X -At -h 127.0.0.1 -U osinara_workflow -d osinara_workflow -c 'SELECT count(*) FROM runs')"
      echo "FILES $(docker run --rm -v "$VOLUME:/data" "$APP_IMAGE" sh -c 'ls /data | tr "\\n" ","; cat /data/kept.txt')"
      echo "STATUS 0"
    `;
    let result: { out: string; status: number | null };
    try {
      result = bash(script);
    } finally {
      bash(
        `docker rm -f ${container} >/dev/null 2>&1; docker volume rm ${volume} >/dev/null 2>&1; true`,
      );
      rmSync(base, { force: true, recursive: true });
    }

    // Whole lines: `RUNS 10` must not pass for `RUNS 1`.
    const lines = result.out.split("\n");
    for (const line of [
      "STATUS 0",
      "PEOPLE before",
      "NEW_TABLE f",
      "VECTOR 1",
      "RUNS 1",
      "WF_NEW f",
      "WF_OWNER osinara_workflow",
      "WF_READ 1",
      "FILES kept.txt,before",
    ]) {
      expect(lines).toContain(line);
    }
  }, 300_000);
});
