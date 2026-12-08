/**
 * The deploy controller replaces the `osinara` command (release.sh, plan
 * 2026-12-06-installer-and-commands), run in bash against a fake curl.
 *
 * Constructs covered:
 * - `update_command_binary` replaces the managed binary under /opt/osinara/bin with this release's
 *   `osinara-linux-x64`, checked against the release's own `osinara-linux-x64.sha256`.
 * - A wrong checksum or a failed download leaves the command as it was, logs
 *   `DEPLOY_CLI_UPDATE_FAILED` and never reaches the deploy's ERR trap: the deploy is already
 *   healthy and recorded when this step runs.
 * - An install that keeps a plain file at /usr/local/bin/osinara is skipped without a download.
 * - A failing log line or a TERM during the step never reaches the deploy's ERR or signal handler:
 *   the step ends, the handlers in place before it are back (review of plan
 *   2026-12-06-installer-and-commands).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const RELEASE_SH = join(import.meta.dirname, "release.sh");
const NEW_BINARY = "new osinara binary";

function run(options: {
  binaryFails?: boolean;
  checksum?: string;
  /** `install` copies the binary, then the step's subshell dies, as under a group-wide TERM. */
  dieAfterInstall?: boolean;
  layout: "managed" | "plain";
  logFails?: boolean;
  /** The controller's own process gets a TERM while its log line is written. */
  termInLog?: boolean;
  termDuringDownload?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), "osinara-command-update-"));
  mkdirSync(join(dir, "usr-local-bin"));
  mkdirSync(join(dir, "opt-bin"));
  const link = join(dir, "usr-local-bin", "osinara");
  const target = join(dir, "opt-bin", "osinara");
  writeFileSync(target, "old osinara binary", { mode: 0o755 });
  if (options.layout === "managed") symlinkSync(target, link);
  else writeFileSync(link, "old osinara binary", { mode: 0o755 });
  writeFileSync(join(dir, "server.env"), "TELEGRAM_BOT_TOKEN=x\n");
  writeFileSync(
    join(dir, "release.json"),
    JSON.stringify({
      assets: [
        {
          name: "osinara-linux-x64",
          url: "https://api.github.com/repos/ilkruglov/osinara/releases/assets/1",
        },
        {
          name: "osinara-linux-x64.sha256",
          url: "https://api.github.com/repos/ilkruglov/osinara/releases/assets/2",
        },
      ],
    }),
  );
  const checksum = options.checksum ?? createHash("sha256").update(NEW_BINARY).digest("hex");
  const script = `
    set -Eeuo pipefail
    trap 'echo ERR_TRAP' ERR
    trap 'echo HANDLE_SIGNAL' TERM
    SERVER_ENV=${JSON.stringify(join(dir, "server.env"))}; WORK_DIR=${JSON.stringify(dir)}
    REQUESTED_VERSION=1.8.76
    fail() { echo "FAIL $1"; return 1; }
    log_event() { echo "EVENT $1"; ${options.termInLog ? 'kill -TERM "$$";' : ""} ${options.logFails ? "return 5;" : ""} }
    ${options.dieAfterInstall ? 'install() { command install "$@"; kill -KILL "$BASHPID"; }' : ""}
    curl() {
      local out="" prev="" url=""
      for arg in "$@"; do [[ "$prev" == "--output" ]] && out="$arg"; prev="$arg"; url="$arg"; done
      echo "CURL $url" >> "$WORK_DIR/curl.log"
      case "$url" in
        */assets/1) ${options.termDuringDownload ? 'kill -TERM "$$";' : ""} ${options.binaryFails ? "return 22" : `printf '%s' ${JSON.stringify(NEW_BINARY)} > "$out"`} ;;
        */assets/2) printf '%s  osinara-linux-x64\\n' ${JSON.stringify(checksum)} > "$out" ;;
      esac
    }
    source ${JSON.stringify(RELEASE_SH)}
    prepare_github_auth
    update_command_binary ${JSON.stringify(link)} ${JSON.stringify(target)}
    trap -p TERM
    echo DONE
  `;
  const result = spawnSync("bash", ["-c", script], { encoding: "utf8" });
  let curls = "";
  try {
    curls = readFileSync(join(dir, "curl.log"), "utf8");
  } catch {
    curls = "";
  }
  return {
    binary: readFileSync(target, "utf8"),
    leftovers: readdirSync(join(dir, "opt-bin")).filter((name) => name.includes(".pending.")),
    curls,
    mode: statSync(target).mode & 0o777,
    out: `${result.stdout}${result.stderr}`,
    status: result.status,
  };
}

describe("release.sh command update", () => {
  it("replaces the managed command with this release's checked binary", () => {
    const result = run({ layout: "managed" });

    expect(result.binary).toBe(NEW_BINARY);
    expect(result.mode).toBe(0o755);
    expect(result.out).toContain("EVENT DEPLOY_CLI_UPDATED");
    expect(result.out).toContain("DONE");
    expect(result.out).not.toContain("ERR_TRAP");
  });

  it.each([
    ["a wrong checksum", { checksum: "0".repeat(64) }],
    ["a failed download", { binaryFails: true }],
  ])("keeps the command and the deploy on %s", (_case, failure) => {
    const result = run({ layout: "managed", ...failure });

    expect(result.binary).toBe("old osinara binary");
    expect(result.out).toContain("EVENT DEPLOY_CLI_UPDATE_FAILED");
    expect(result.out).toContain("DONE");
    expect(result.out).not.toContain("ERR_TRAP");
    expect(result.status).toBe(0);
  });

  it("skips an install that keeps a plain command file, without a download", () => {
    const result = run({ layout: "plain" });

    expect(result.out).toContain("EVENT DEPLOY_CLI_UPDATE_SKIPPED");
    expect(result.curls).toBe("");
    expect(result.binary).toBe("old osinara binary");
  });

  it("keeps a failing log line after the step away from the ERR trap", () => {
    const result = run({ layout: "managed", logFails: true });

    expect(result.out).toContain("EVENT DEPLOY_CLI_UPDATED");
    expect(result.out).toContain("DONE");
    expect(result.out).not.toContain("ERR_TRAP");
  });

  it("finishes a replacement under a TERM sent only to the controller and keeps its handler", () => {
    const result = run({ layout: "managed", termDuringDownload: true });

    // The subshell went on and replaced the command, so the log says so, not "interrupted".
    expect(result.binary).toBe(NEW_BINARY);
    expect(result.out).toContain("EVENT DEPLOY_CLI_UPDATED");
    expect(result.out).not.toContain("HANDLE_SIGNAL\n");
    expect(result.out).toContain("trap -- 'echo HANDLE_SIGNAL' SIGTERM");
    expect(result.status).toBe(0);
  });

  it("logs an interrupted replacement that did not complete", () => {
    const result = run({ binaryFails: true, layout: "managed", termDuringDownload: true });

    expect(result.binary).toBe("old osinara binary");
    expect(result.out).toContain("EVENT DEPLOY_CLI_UPDATE_INTERRUPTED");
    expect(result.out).not.toContain("HANDLE_SIGNAL\n");
  });

  it("removes the copy a killed step left before its rename", () => {
    const result = run({ dieAfterInstall: true, layout: "managed" });

    expect(result.leftovers).toEqual([]);
    expect(result.binary).toBe("old osinara binary");
    expect(result.out).toContain("EVENT DEPLOY_CLI_UPDATE_FAILED");
  });

  it.each(["managed", "plain"] as const)(
    "keeps a TERM during the step's own log line (%s) away from the deploy's handler",
    (layout) => {
      const result = run({ layout, termInLog: true });

      expect(result.out).not.toContain("HANDLE_SIGNAL\n");
      expect(result.out).toContain("DONE");
      expect(result.status).toBe(0);
    },
  );

  it("is the deploy's last step, after the controller, with the success log kept out of ERR", () => {
    const main = readFileSync(join(import.meta.dirname, "..", "production-deploy.sh"), "utf8");
    const controller = main.indexOf("  install_controller_scripts\n");
    const step = main.indexOf(
      '  update_command_binary "/usr/local/bin/osinara" "${BIN_DIR}/osinara"\n',
    );
    const success = main.indexOf(
      '  log_event "DEPLOY_RELEASE_SUCCEEDED" "Release v${REQUESTED_VERSION} is healthy" || true\n',
    );

    expect(controller).toBeGreaterThan(-1);
    expect(step).toBeGreaterThan(controller);
    expect(success).toBeGreaterThan(step);
  });
});
