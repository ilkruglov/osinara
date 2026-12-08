/**
 * Shared bash harness of the rollback tests (`rollback.test.ts`, `rollback-main.test.ts`): a deploy
 * backup on disk and the controller's modules sourced with docker and Compose stubbed.
 *
 * Exports:
 * - `SCRIPTS`, `FILES`: the controller's directory and the five release files a backup carries.
 * - `backup`: a backup directory with its files and `SHA256SUMS`.
 * - `run`: a bash body run after `backup.sh` and `database.sh`, with the calls it made.
 * - `base`, `removeCreated`: a temporary install directory, and their removal after each test.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SCRIPTS = import.meta.dirname;
export const FILES = [
  ".env",
  "agent-model-providers.json",
  "release.env",
  "compose.installation.json",
  "osinara-deployment.json",
];

export function backup(
  base: string,
  name: string,
  version: string,
  extra: Record<string, string> = {},
) {
  const dir = join(base, "backups", name);
  mkdirSync(dir, { recursive: true });
  const files: Record<string, string> = {
    ".env": "TELEGRAM_BOT_TOKEN='x'\n",
    "agent-model-providers.json": "{}\n",
    "compose.installation.json": JSON.stringify({ volumes: { "workspace-data": {} } }),
    "osinara-deployment.json": JSON.stringify({
      images: { app: `ghcr.io/x/app@sha256:${"a".repeat(64)}`, edge: "ghcr.io/x/edge@sha256:e" },
      version,
    }),
    "osinara-production-workspace-data.tar.gz": "archive",
    "postgres.dump": "dump",
    "release.env": "OSINARA_APP_IMAGE=x\n",
    "workflow-postgres.dump": "workflow dump",
    ...extra,
  };
  for (const [file, content] of Object.entries(files)) {
    writeFileSync(join(dir, file), content, { mode: file.endsWith("env") ? 0o600 : 0o644 });
  }
  const sums = Object.keys(files)
    .filter((file) => file !== "SHA256SUMS")
    .map((file) => `${createHash("sha256").update(files[file]!).digest("hex")}  ${file}`)
    .join("\n");
  writeFileSync(join(dir, "SHA256SUMS"), `${sums}\n`);
  return dir;
}

export function run(base: string, body: string, stubs = "", after = "") {
  const script = `
    set -Eeuo pipefail
    BASE_DIR=${JSON.stringify(base)}; BACKUPS_DIR="$BASE_DIR/backups"
    ROLLBACK_JOURNAL="$BASE_DIR/rollback-in-progress"
    fail() { echo "FAIL $1"; return 1; }
    log_event() { echo "EVENT $1"; }
    require_semver() { [[ "$1" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]]; }
    compose_current() { echo "COMPOSE $*" >> "$BASE_DIR/calls"; [[ "$*" != *pg_restore* ]] || cat > /dev/null; }
    psql_current() { cat > /dev/null; }
    docker() { echo "DOCKER $*" >> "$BASE_DIR/calls"; }
    # Tests do not run as root: the owner flags of install are dropped, the rest is real.
    install() { local args=(); while [[ $# -gt 0 ]]; do case "$1" in -o|-g) shift 2;; *) args+=("$1"); shift;; esac; done; command install "\${args[@]}"; }
    ${stubs}
    source ${JSON.stringify(join(SCRIPTS, "backup.sh"))}
    source ${JSON.stringify(join(SCRIPTS, "database.sh"))}
    ${after}
    # As in the entrypoint: a failing step reaches the ERR trap and stops the run there.
    trap 'echo "STATUS $?"; exit 0' ERR
    ${body}
    echo "STATUS 0"
  `;
  const result = spawnSync("bash", ["-c", script], { encoding: "utf8" });
  let calls = "";
  try {
    calls = readFileSync(join(base, "calls"), "utf8");
  } catch {
    calls = "";
  }
  return { calls, out: `${result.stdout}${result.stderr}` };
}

const created: string[] = [];

export function removeCreated(): void {
  for (const dir of created.splice(0)) rmSync(dir, { force: true, recursive: true });
}

export function base(): string {
  const dir = mkdtempSync(join(tmpdir(), "osinara-rollback-"));
  created.push(dir);
  mkdirSync(join(dir, "backups"));
  return dir;
}
