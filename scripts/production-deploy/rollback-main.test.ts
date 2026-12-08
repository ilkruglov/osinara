/**
 * The rollback entrypoint, `rollback_main` of production-deploy.sh (plan 2026-12-08-product-fixes),
 * run with the entrypoint's own failure handler and traps and every step recorded.
 *
 * Constructs covered:
 * - The order: nothing changes before the checks and the journal, the services start only after
 *   every restore, and the journal goes last.
 * - A failure or a signal while the rollback changes the server stops the services; before it, in
 *   a failing plan, and once the backup is marked nothing is stopped.
 * - The plan names the phase and the mark; a backup other than the one shown is refused.
 * - The minute deploy run stays away while a rollback is unfinished.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { backup, base, removeCreated, run, SCRIPTS } from "./rollback.test-fixtures.js";

afterEach(removeCreated);

const ENTRYPOINT = readFileSync(join(SCRIPTS, "..", "production-deploy.sh"), "utf8");
const between = (start: string, end: string) =>
  ENTRYPOINT.slice(ENTRYPOINT.indexOf(start), ENTRYPOINT.indexOf(end));

/**
 * `rollback_main` itself, with the entrypoint's failure handler and traps, every step recorded.
 * `start` is what starting the restored release does: succeed, fail, or get a TERM signal.
 */
function rollbackMain(
  base: string,
  args: string,
  options: {
    haltFails?: boolean;
    lockBusy?: boolean;
    start?: "fails" | "signal";
    stubs?: string;
  } = {},
) {
  const definition = between("rollback_main() {", "\nmain() {");
  const manifest = join(base, "osinara-deployment.json");
  writeFileSync(manifest, JSON.stringify({ version: "1.8.75" }));
  const step = (name: string) => `${name}() { echo "${name} $*" >> "$BASE_DIR/steps"; }`;
  const start = options.start
    ? { fails: "return 1;", signal: "kill -TERM $$;" }[options.start]
    : "";
  return run(
    base,
    `trap 'handle_failure "$?" "$LINENO" "command failed"' ERR
    trap 'handle_signal SIGTERM' TERM
    rollback_main ${args}`,
    options.stubs ?? "",
    `
    ROLLBACK_MODE=0; ROLLBACK_HALT_ON_FAILURE=0; FAILURE_HANDLING=0; LOCK_FILE="$BASE_DIR/deploy.lock"
    CURRENT_MANIFEST=${JSON.stringify(manifest)}
    require_server_boundary() { :; }
    require_release_environment_clean() { :; }
    flock() { ${options.lockBusy ? "return 1;" : ":;"} }
    set_current_release_paths() { :; }
    ${[
      "verify_rollback_backup",
      "require_rollback_images",
      "stop_current_services",
      "restore_rollback_databases",
      "restore_durable_volumes",
      "restore_release_files",
      "mark_rolled_back_proposal",
      "forget_unfinished_settings_change",
      "retire_rolled_back_release",
    ]
      .map(step)
      .join("\n")}
    compose_current() { echo "compose_current $*" >> "$BASE_DIR/steps"; }
    restart_current_release() { echo "restart_current_release" >> "$BASE_DIR/steps"; ${start} }
    halt_rollback_services() { echo "halt_rollback_services" >> "$BASE_DIR/steps"; ${options.haltFails ? "return 1;" : ""} }
    ${between("handle_failure() {", "\nhandle_signal() {")}
    ${between("handle_signal() {", "\ncleanup_runtime_files() {")}
    ${definition}
    `,
  );
}

function steps(base: string): string[] {
  try {
    return readFileSync(join(base, "steps"), "utf8").trim().split("\n");
  } catch {
    return [];
  }
}

describe("rollback_main", () => {
  const NAME = "20261205T100000Z-to-v1.8.75";

  it("restores everything, then starts the release, marks the backup and drops the journal", () => {
    const dir = base();
    const named = backup(dir, NAME, "1.8.74");

    const { out } = rollbackMain(dir, `apply ${NAME} 1.8.74`);

    expect(out).toContain("STATUS 0");
    expect(steps(dir).map((line) => line.split(" ")[0])).toEqual([
      "verify_rollback_backup",
      "require_rollback_images",
      "stop_current_services",
      "compose_current",
      "restore_rollback_databases",
      "restore_durable_volumes",
      "restore_release_files",
      "mark_rolled_back_proposal",
      "forget_unfinished_settings_change",
      "restart_current_release",
      "retire_rolled_back_release",
    ]);
    expect(readFileSync(join(named, "rolled-back"), "utf8")).toMatch(/^\d{4}-/u);
    expect(() => readFileSync(join(dir, "rollback-in-progress"))).toThrow();
  });

  it.each([
    ["fails", "fails"],
    ["is interrupted", "signal"],
  ] as const)(
    "stops the services when starting the release %s, and keeps the journal at restored",
    (_case, start) => {
      const dir = base();
      const named = backup(dir, NAME, "1.8.74");

      const { out } = rollbackMain(dir, `apply ${NAME} 1.8.74`, { start });

      if (start === "fails") expect(out).toContain("FAIL ROLLBACK_START_FAILED");
      expect(out).toContain("EVENT ROLLBACK_FAILED");
      expect(out).not.toContain("EVENT ROLLBACK_STOP_FAILED");
      expect(steps(dir).slice(-2)).toEqual(["restart_current_release", "halt_rollback_services"]);
      expect(readFileSync(join(dir, "rollback-in-progress"), "utf8")).toBe(`${NAME}\nrestored\n`);
      expect(() => readFileSync(join(named, "rolled-back"))).toThrow();
    },
  );

  it("stops the services when the journal is in place but not yet on disk", () => {
    const dir = base();
    backup(dir, NAME, "1.8.74");

    const { out } = rollbackMain(dir, `apply ${NAME} 1.8.74`, {
      stubs: 'sync() { [[ "$2" != "$BASE_DIR" ]]; }',
    });

    expect(out).toContain("EVENT ROLLBACK_FAILED");
    expect(steps(dir)).toEqual([
      "verify_rollback_backup ",
      "require_rollback_images ",
      "halt_rollback_services",
    ]);
  });

  it("stops nothing when the journal could not be written: nothing changed yet", () => {
    const dir = base();
    backup(dir, NAME, "1.8.74");

    const { out } = rollbackMain(dir, `apply ${NAME} 1.8.74`, {
      stubs: 'sync() { [[ "$2" != *.tmp ]]; }',
    });

    expect(out).toContain("EVENT ROLLBACK_FAILED");
    expect(steps(dir)).not.toContain("halt_rollback_services");
    expect(() => readFileSync(join(dir, "rollback-in-progress"))).toThrow();
  });

  it("stops the services when a repeat fails to start the restored release", () => {
    const dir = base();
    backup(dir, NAME, "1.8.74");
    writeFileSync(join(dir, "rollback-in-progress"), `${NAME}\nrestored\n`);

    const { out } = rollbackMain(dir, `apply ${NAME} 1.8.74`, { start: "fails" });

    expect(out).toContain("FAIL ROLLBACK_START_FAILED");
    expect(steps(dir).slice(-2)).toEqual(["restart_current_release", "halt_rollback_services"]);
  });

  it("says so when the services could not be stopped after a failure", () => {
    const dir = base();
    backup(dir, NAME, "1.8.74");

    const { out } = rollbackMain(dir, `apply ${NAME} 1.8.74`, { haltFails: true, start: "fails" });

    expect(out).toContain("EVENT ROLLBACK_STOP_FAILED");
    expect(out).toContain("EVENT ROLLBACK_FAILED");
  });

  it("leaves the started release running when only the journal is left after the mark", () => {
    const dir = base();
    backup(dir, NAME, "1.8.74");
    writeFileSync(join(dir, "rollback-in-progress"), `${NAME}\nrestored\n`);

    // Interrupted after the backup was marked: the rollback is done, the release is healthy.
    const { out } = rollbackMain(dir, `apply ${NAME} 1.8.74`, {
      stubs: 'sync() { [[ "$*" != *rolled-back* ]] || kill -TERM $$; }',
    });

    expect(out).toContain("EVENT ROLLBACK_FAILED");
    expect(steps(dir)).not.toContain("halt_rollback_services");
  });

  it("stops nothing when only the plan is read and it fails", () => {
    const dir = base();
    backup(dir, NAME, "1.8.74", { "rolled-back": "done" });
    writeFileSync(join(dir, "rollback-in-progress"), `${NAME}\nrestored\n`);

    const { out } = rollbackMain(dir, "plan", { lockBusy: true });

    expect(out).toContain("FAIL ROLLBACK_UPDATE_RUNNING");
    expect(steps(dir)).toEqual([]);
  });

  it("names the phase and the mark in the plan, so the command says what a repeat does", () => {
    const dir = base();
    backup(dir, NAME, "1.8.74");
    const plan = () =>
      JSON.parse(
        rollbackMain(dir, "plan")
          .out.split("\n")
          .find((line) => line.startsWith("{"))!,
      );

    expect(plan()).toMatchObject({ finished: false, phase: "", resuming: false });
    writeFileSync(join(dir, "rollback-in-progress"), `${NAME}\nrestored\n`);
    expect(plan()).toMatchObject({ finished: false, phase: "restored", resuming: true });
    writeFileSync(join(dir, "backups", NAME, "rolled-back"), "done");
    expect(plan()).toMatchObject({ finished: true, phase: "restored", resuming: true });
  });

  it("only starts the release again after the data were restored", () => {
    const dir = base();
    backup(dir, NAME, "1.8.74");
    writeFileSync(join(dir, "rollback-in-progress"), `${NAME}\nrestored\n`);

    const { out } = rollbackMain(dir, `apply ${NAME} 1.8.74`);

    expect(out).toContain("STATUS 0");
    expect(steps(dir).map((line) => line.split(" ")[0])).toEqual([
      "require_rollback_images",
      "restart_current_release",
      "retire_rolled_back_release",
    ]);
  });

  it("restores nothing again when only the journal was left after a finished rollback", () => {
    const dir = base();
    backup(dir, NAME, "1.8.74", { "rolled-back": "done" });
    writeFileSync(join(dir, "rollback-in-progress"), `${NAME}\nrestored\n`);

    const { out } = rollbackMain(dir, `apply ${NAME} 1.8.74`);

    expect(out).toContain("STATUS 0");
    expect(steps(dir)).toEqual([]);
    expect(() => readFileSync(join(dir, "rollback-in-progress"))).toThrow();
  });

  it("refuses a backup other than the one shown, before any step", () => {
    const dir = base();
    backup(dir, NAME, "1.8.74");
    backup(dir, "20261206T100000Z-to-v1.8.76", "1.8.74");

    const { out } = rollbackMain(dir, `apply ${NAME} 1.8.74`);

    expect(out).toContain("FAIL ROLLBACK_PLAN_CHANGED");
    expect(steps(dir)).toEqual([]);
  });

  it("keeps the minute deploy run away while a rollback is unfinished", () => {
    const dir = base();
    writeFileSync(join(dir, "rollback-in-progress"), `${NAME}\nrestoring\n`);
    const definition = between("\nmain() {", "\ntrap 'handle_failure");

    const { out } = run(
      dir,
      "main",
      "",
      `
      LOCK_FILE="$BASE_DIR/deploy.lock"
      require_server_boundary() { :; }
      require_release_environment_clean() { :; }
      flock() { :; }
      reconcile_stale_deployments() { echo RECONCILE; }
      claim_approved_proposal() { echo CLAIM; }
      ${definition}
      `,
    );

    expect(out).toContain("EVENT DEPLOY_ROLLBACK_IN_PROGRESS");
    expect(out).not.toContain("RECONCILE");
    expect(out).not.toContain("CLAIM");
  });
});
