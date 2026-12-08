/**
 * `osinara rollback` (plan 2026-12-08-product-fixes).
 *
 * Constructs covered:
 * - `runRollbackCommand`: reads the controller's plan, tells what is lost and asks the version to
 *   return to; only that exact version runs the rollback; a wrong answer changes nothing.
 * - A controller without the rollback mode is named as such; a failed rollback says the services
 *   stay down and the same command repeats it; a refusal names the controller's reason, also from
 *   a plain `CODE: text` line.
 * - An unfinished rollback is told by what the repeat does: restore again, only start, or only drop
 *   the journal.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { rollbackStateOnDisk, runRollbackCommand } from "./rollback-command.js";

const PLAN = JSON.stringify({
  backup: "20261205T100000Z-to-v1.8.75",
  code: "ROLLBACK_PLAN",
  currentVersion: "1.8.75",
  resuming: false,
  rolledBackUpdate: "1.8.75",
  targetVersion: "1.8.74",
});

function prompts(answer: string) {
  return {
    confirm: vi.fn(),
    secret: vi.fn(),
    select: vi.fn(),
    text: vi.fn().mockResolvedValue(answer),
  };
}

describe("runRollbackCommand", () => {
  it("asks the version to return to, after telling what is lost, then rolls back", async () => {
    const runController = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 0, stderr: "", stdout: `${PLAN}\n` })
      .mockResolvedValueOnce({
        exitCode: 0,
        stderr: "",
        stdout: '{"code":"ROLLBACK_SUCCEEDED","version":"1.8.74"}\n',
      });
    const ask = prompts(" 1.8.74 ");

    await expect(
      runRollbackCommand({ prompts: ask, rollbackState: () => "none" as const, runController }),
    ).resolves.toEqual({
      code: "ROLLBACK_SUCCEEDED",
      version: "1.8.74",
    });
    const question = String(ask.text.mock.calls[0]?.[0]);
    expect(question).toContain("1.8.74");
    expect(question).toContain("пропадёт");
    expect(question).toContain("повторно");
    expect(question).toContain("голосовые");
    // The terminal adds the colon itself.
    expect(question.trimEnd().endsWith(":")).toBe(false);
    expect(runController.mock.calls).toEqual([
      [["rollback", "plan"], "capture"],
      [["rollback", "apply", "20261205T100000Z-to-v1.8.75", "1.8.74"], "show"],
    ]);
  });

  it("changes nothing when the answer is not that version", async () => {
    const runController = vi.fn().mockResolvedValue({ exitCode: 0, stderr: "", stdout: PLAN });

    await expect(
      runRollbackCommand({
        prompts: prompts("да"),
        rollbackState: () => "none" as const,
        runController,
      }),
    ).rejects.toMatchObject({ code: "OSINARA_ROLLBACK_NOT_CONFIRMED" });
    expect(runController).toHaveBeenCalledTimes(1);
  });

  it("names a controller that has no rollback yet", async () => {
    const runController = vi.fn().mockResolvedValue({
      exitCode: 1,
      stderr: '{"code":"DEPLOY_ARGUMENT_INVALID","message":"x"}\n',
      stdout: "",
    });

    await expect(
      runRollbackCommand({
        prompts: prompts("1.8.74"),
        rollbackState: () => "none" as const,
        runController,
      }),
    ).rejects.toMatchObject({ code: "OSINARA_ROLLBACK_UNSUPPORTED" });
  });

  it("passes on the controller's own reason, not the trap's general code", async () => {
    const runController = vi.fn().mockResolvedValue({
      exitCode: 1,
      stderr:
        '{"code":"ROLLBACK_ALREADY_DONE","message":"x"}\n{"code":"ROLLBACK_FAILED","message":"y"}\n',
      stdout: "",
    });

    await expect(
      runRollbackCommand({
        prompts: prompts("1.8.74"),
        rollbackState: () => "none" as const,
        runController,
      }),
    ).rejects.toMatchObject({
      code: "OSINARA_ROLLBACK_REFUSED",
      message: expect.stringContaining("ROLLBACK_ALREADY_DONE") as unknown,
    });
  });

  it("names the reason of a check that writes a plain line", async () => {
    const runController = vi.fn().mockResolvedValue({
      exitCode: 1,
      stderr: "DEPLOY_PATH_PERMISSIONS_INVALID: /opt/osinara has 0:0:755; expected 0:0:750\n",
      stdout: "",
    });

    await expect(
      runRollbackCommand({
        prompts: prompts("1.8.74"),
        rollbackState: () => "none" as const,
        runController,
      }),
    ).rejects.toMatchObject({
      code: "OSINARA_ROLLBACK_REFUSED",
      message: expect.stringContaining(
        "DEPLOY_PATH_PERMISSIONS_INVALID: /opt/osinara has 0:0:755",
      ) as unknown,
    });
  });

  it.each([
    [{ finished: false, phase: "restoring" }, "повторён с начала", true],
    [{ finished: false, phase: "restored" }, "запустит её снова", false],
    [{ finished: true, phase: "restored" }, "уже выполнен", false],
  ])("tells what repeating %o does", async (state, said, loses) => {
    const plan = JSON.stringify({ ...JSON.parse(PLAN), ...state, resuming: true });
    const runController = vi.fn().mockResolvedValue({ exitCode: 0, stderr: "", stdout: plan });
    const ask = prompts("нет");

    await expect(
      runRollbackCommand({
        prompts: ask,
        rollbackState: () => "unfinished" as const,
        runController,
      }),
    ).rejects.toMatchObject({ code: "OSINARA_ROLLBACK_NOT_CONFIRMED" });
    const question = String(ask.text.mock.calls[0]?.[0]);
    expect(question).toContain(said);
    expect(question.includes("пропадёт")).toBe(loses);
  });

  it("says Mia runs when only the mark of a finished rollback is left", async () => {
    const runController = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 0, stderr: "", stdout: PLAN })
      .mockResolvedValueOnce({ exitCode: 143, stderr: "", stdout: "" });
    const rollbackState = vi.fn().mockReturnValue("done");

    await expect(
      runRollbackCommand({ prompts: prompts("1.8.74"), rollbackState, runController }),
    ).rejects.toMatchObject({
      code: "OSINARA_ROLLBACK_FAILED",
      message: expect.stringContaining("Мия работает") as unknown,
    });
    expect(rollbackState).toHaveBeenCalledWith("20261205T100000Z-to-v1.8.75");
  });

  it("says the services stay down only when the rollback had begun", async () => {
    const failing = () =>
      vi
        .fn()
        .mockResolvedValueOnce({ exitCode: 0, stderr: "", stdout: PLAN })
        .mockResolvedValueOnce({ exitCode: 1, stderr: "", stdout: "" });

    await expect(
      runRollbackCommand({
        prompts: prompts("1.8.74"),
        rollbackState: () => "unfinished" as const,
        runController: failing(),
      }),
    ).rejects.toMatchObject({
      code: "OSINARA_ROLLBACK_FAILED",
      message: expect.stringContaining("Мия остановлена") as unknown,
    });
    await expect(
      runRollbackCommand({
        prompts: prompts("1.8.74"),
        rollbackState: () => "none" as const,
        runController: failing(),
      }),
    ).rejects.toMatchObject({
      code: "OSINARA_ROLLBACK_FAILED",
      message: expect.stringContaining("ничего не изменено") as unknown,
    });
  });
});

describe("rollbackStateOnDisk", () => {
  it("reads the journal and the mark of the backup that was shown", () => {
    const base = mkdtempSync(join(tmpdir(), "osinara-rollback-state-"));
    try {
      const paths = { backups: join(base, "backups"), journal: join(base, "rollback-in-progress") };
      const shown = "20261205T100000Z-to-v1.8.75";
      mkdirSync(join(paths.backups, shown), { recursive: true });
      const state = () => rollbackStateOnDisk(shown, paths);

      expect(state()).toBe("none");
      writeFileSync(paths.journal, `${shown}\nrestored\n`);
      expect(state()).toBe("unfinished");
      writeFileSync(join(paths.backups, shown, "rolled-back"), "done");
      expect(state()).toBe("done");
      // Another rollback's journal is that rollback, unfinished, whatever this backup's mark says.
      writeFileSync(paths.journal, "20261209T100000Z-to-v1.8.76\nrestoring\n");
      expect(state()).toBe("unfinished");
    } finally {
      rmSync(base, { force: true, recursive: true });
    }
  });
});
