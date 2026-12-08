/**
 * `osinara rollback`: the server back to the backup of the last update (plan
 * 2026-12-08-product-fixes).
 *
 * Exports:
 * - `RollbackCommandDependencies`: the controller run and the terminal prompts.
 * - `runRollbackCommand`: shows what the rollback returns to and what is lost, asks the version
 *   typed back, runs it.
 * - `runDeployController`: the installed controller, `/opt/osinara/bin/production-deploy.sh`.
 * - `rollbackStateOnDisk`: after a failed apply, what the controller's journal and the shown
 *   backup's mark say (`RollbackCommandDependencies.rollbackState`).
 *
 * Key constructs:
 * - The work is the deploy controller's own (`production-deploy.sh rollback`, the same scripts,
 *   locks and backup as an update): this command only asks and reports. The plan is read first,
 *   so the person confirms the exact version the backup holds.
 * - Typing the version is the confirmation: a «yes» by habit must not erase a day of messages.
 * - A controller from before this change has no rollback; it answers `DEPLOY_ARGUMENT_INVALID`.
 * - An unfinished rollback is told by what the repeat does (the plan's phase and mark): restore
 *   again, only start the release, or only drop the journal.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { asRecord } from "../../agent/lib/json-value.js";
import type { PromptAdapter } from "./contracts.js";
import { InstallerError } from "./errors.js";

export interface RollbackCommandDependencies {
  readonly prompts: Pick<PromptAdapter, "text">;
  /**
   * After a failed apply: no journal (nothing changed), a journal (the services are stopped until a
   * repeat), or a journal beside the backup's mark (the rollback is done and Mia runs).
   */
  readonly rollbackState: (backup: string) => "done" | "none" | "unfinished";
  /** `capture` keeps the controller's log for the error; `show` streams it to the terminal. */
  readonly runController: (
    args: readonly string[],
    log: "capture" | "show",
  ) => Promise<{ exitCode: number; stderr: string; stdout: string }>;
}

interface RollbackPlan {
  readonly backup: string;
  readonly currentVersion: string;
  /** The backup is marked rolled back to: only the journal is left. */
  readonly finished: boolean;
  /** The data are restored: the repeat only starts the release. */
  readonly restored: boolean;
  readonly resuming: boolean;
  readonly rolledBackUpdate: string;
  readonly targetVersion: string;
}

function lastJson(text: string): Record<string, unknown> | null {
  const line = text.trim().split("\n").at(-1);
  if (!line) return null;
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return null;
  }
}

/** `CODE: text`, as the controller's checks before its modules load write it. */
const PLAIN_REASON = /^[A-Z][A-Z0-9_]+: /u;

/**
 * The controller's own reasons, a JSON line's code or a plain `CODE: text` line; the ERR trap's
 * general `ROLLBACK_FAILED` follows the real one.
 */
function controllerReasons(stderr: string): string[] {
  return stderr.split("\n").flatMap((line) => {
    const code = lastJson(line)?.code;
    if (typeof code === "string") return code === "ROLLBACK_FAILED" ? [] : [code];
    return PLAIN_REASON.test(line.trim()) ? [line.trim()] : [];
  });
}

function readPlan(stdout: string): RollbackPlan {
  const plan = lastJson(stdout);
  const text = (key: string) => {
    const value = plan?.[key];
    return typeof value === "string" ? value : null;
  };
  const targetVersion = text("targetVersion");
  const currentVersion = text("currentVersion");
  const backup = text("backup");
  const rolledBackUpdate = text("rolledBackUpdate");
  if (
    plan?.code !== "ROLLBACK_PLAN" ||
    !targetVersion ||
    !currentVersion ||
    !backup ||
    !rolledBackUpdate
  ) {
    throw new InstallerError(
      "OSINARA_ROLLBACK_PLAN_INVALID",
      "Контроллер обновлений не сообщил, к чему вернуть сервер; ничего не изменено",
    );
  }
  return {
    backup,
    currentVersion,
    finished: plan.finished === true,
    restored: plan.phase === "restored",
    resuming: plan.resuming === true,
    rolledBackUpdate,
    targetVersion,
  };
}

function warning(plan: RollbackPlan): string {
  const taken = plan.backup
    .slice(0, 15)
    .replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/u, "$3.$2.$1 $4:$5 UTC");
  // The terminal adds the colon.
  const confirm = `Для подтверждения введите версию ${plan.targetVersion}`;
  if (plan.resuming && plan.finished) {
    return [
      `Откат к версии ${plan.targetVersion} уже выполнен, осталась только запись о незаконченном откате. Команда уберёт её; данные не меняются.`,
      confirm,
    ].join("\n");
  }
  if (plan.resuming && plan.restored) {
    return [
      `Прошлый откат уже вернул данные копии, но версия ${plan.targetVersion} не запустилась. Команда запустит её снова; данные больше не меняются.`,
      confirm,
    ].join("\n");
  }
  return [
    plan.resuming
      ? `Прошлый откат не закончился. Он будет повторён с начала: к версии ${plan.targetVersion}, к копии от ${taken}.`
      : `Откат вернёт Мию к версии ${plan.targetVersion}: к копии, сделанной перед обновлением до ${plan.rolledBackUpdate} (${taken}). Сейчас стоит ${plan.currentVersion}.`,
    "Всё, что записано после этой копии, пропадёт: сообщения, память, файлы и настройки.",
    "Напоминания и сценарии, чей срок наступил после неё, могут прийти повторно, а голосовые из очереди могут быть расшифрованы повторно.",
    confirm,
  ].join("\n");
}

export async function runRollbackCommand(
  dependencies: RollbackCommandDependencies,
): Promise<unknown> {
  const planned = await dependencies.runController(["rollback", "plan"], "capture");
  if (planned.exitCode !== 0) {
    const reasons = controllerReasons(planned.stderr);
    if (reasons.includes("DEPLOY_ARGUMENT_INVALID")) {
      throw new InstallerError(
        "OSINARA_ROLLBACK_UNSUPPORTED",
        "Установленный контроллер обновлений ещё не умеет откат; он появится после следующего обновления",
      );
    }
    throw new InstallerError(
      "OSINARA_ROLLBACK_REFUSED",
      `Откат невозможен, ничего не изменено (${reasons[0] ?? "код не получен"})`,
    );
  }
  const plan = readPlan(planned.stdout);
  const answer = (await dependencies.prompts.text(warning(plan))).trim();
  if (answer !== plan.targetVersion) {
    throw new InstallerError(
      "OSINARA_ROLLBACK_NOT_CONFIRMED",
      "Откат отменён: введённая версия не совпала, ничего не изменено",
    );
  }
  // The backup goes with the version: an update between the question and the answer makes another
  // backup the newest, and the controller refuses it.
  const applied = await dependencies.runController(
    ["rollback", "apply", plan.backup, plan.targetVersion],
    "show",
  );
  const result = lastJson(applied.stdout);
  if (applied.exitCode !== 0 || result?.code !== "ROLLBACK_SUCCEEDED") {
    const state = dependencies.rollbackState(plan.backup);
    throw new InstallerError(
      "OSINARA_ROLLBACK_FAILED",
      {
        done: `Откат к версии ${plan.targetVersion} выполнен, Мия работает, но осталась запись о незаконченном откате. Повторите sudo osinara rollback: он только уберёт её`,
        none: "Откат не начался, ничего не изменено. Причина в строках выше",
        unfinished:
          "Откат не закончен, Мия остановлена. Причина в строках выше; повторите sudo osinara rollback, он продолжит",
      }[state],
    );
  }
  return result;
}

const DEPLOY_CONTROLLER_PATH = "/opt/osinara/bin/production-deploy.sh";

/**
 * The journal's first line names its backup: a journal of another rollback (started in another
 * terminal) is that one, unfinished, whatever the shown backup's mark says.
 */
export function rollbackStateOnDisk(
  backup: string,
  paths: { backups: string; journal: string },
): "done" | "none" | "unfinished" {
  if (!existsSync(paths.journal)) return "none";
  const named = readFileSync(paths.journal, "utf8").split("\n", 1)[0];
  return named === backup && existsSync(join(paths.backups, backup, "rolled-back"))
    ? "done"
    : "unfinished";
}

export function runDeployController(
  args: readonly string[],
  log: "capture" | "show",
): Promise<{ exitCode: number; stderr: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(DEPLOY_CONTROLLER_PATH, [...args], {
      stdio: ["ignore", "pipe", log === "show" ? "inherit" : "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", () =>
      reject(
        new InstallerError(
          "OSINARA_ROLLBACK_CONTROLLER_MISSING",
          `Не удалось запустить ${DEPLOY_CONTROLLER_PATH}; проверьте установку через osinara doctor`,
        ),
      ),
    );
    child.once("close", (code) => resolve({ exitCode: code ?? 1, stderr, stdout }));
  });
}
