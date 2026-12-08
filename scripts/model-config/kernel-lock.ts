/**
 * Kernel lock held by a `flock` child process (util-linux).
 *
 * Exports:
 * - `holdKernelLock`: takes an exclusive non-blocking `flock` on an open file descriptor or a path
 *   and keeps it in a child until the returned release runs or this process dies.
 *
 * Key constructs:
 * - Node has no `flock`; the child holds the open-file description, prints `locked` once it has the
 *   lock and exits when its stdin closes, so a crashed command never leaves the lock behind.
 * - A busy lock is the caller's own error: the model config controller and the deploy controller's
 *   lock (`/run/lock/osinara-production-deploy.lock`) say different things to the person.
 * - A wait (`flock --wait`) rides out a lock held for a moment: the deploy controller takes its
 *   lock every minute to poll for an approved update (code review of plan
 *   2026-12-06-installer-and-commands).
 * - A holder that died before the release (killed, out of memory) means the lock was lost: the
 *   release says so at once instead of waiting for an exit that has already happened.
 */
import { spawn, type ChildProcess } from "node:child_process";

import { modelConfigError, type ModelConfigError } from "./errors.js";

const FLOCK_PATH = "/usr/bin/flock";
const SHELL_PATH = "/bin/sh";
const LOCK_FILE_DESCRIPTOR = 3;
const LOCK_FILE_DESCRIPTOR_PATH = `/proc/self/fd/${LOCK_FILE_DESCRIPTOR}`;
const LOCK_CHILD_SOURCE = `
printf 'locked\\n'
IFS= read -r _ || true
`;

export interface KernelLockOptions {
  readonly busy: () => ModelConfigError;
  /** An open file descriptor handed to the child, or a path `flock` opens (and creates) itself. */
  readonly target: number | string;
  /** Seconds to wait for a held lock; without it a held lock is busy at once. */
  readonly waitSeconds?: number;
}

export type KernelLockRelease = (() => Promise<void>) & {
  /** The holder's process, for tests that need to end it. */
  readonly holderPid: number | undefined;
};

function spawnHolder(options: KernelLockOptions): Promise<ChildProcess> {
  const { target } = options;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      FLOCK_PATH,
      [
        "--exclusive",
        ...(options.waitSeconds === undefined
          ? ["--nonblock"]
          : ["--wait", String(options.waitSeconds)]),
        "--no-fork",
        typeof target === "number" ? LOCK_FILE_DESCRIPTOR_PATH : target,
        SHELL_PATH,
        "-c",
        LOCK_CHILD_SOURCE,
      ],
      {
        stdio:
          typeof target === "number"
            ? ["pipe", "pipe", "ignore", target]
            : ["pipe", "pipe", "ignore"],
      },
    );
    let settled = false;
    child.once("error", () => {
      if (settled) return;
      settled = true;
      rejectPromise(
        modelConfigError(
          "OSINARA_MODEL_CONFIG_LOCK_FAILED",
          `Не удалось запустить ${FLOCK_PATH}; установите util-linux и повторите операцию`,
        ),
      );
    });
    child.stdout?.once("data", (message: Buffer) => {
      if (settled || message.toString("ascii") !== "locked\n") return;
      settled = true;
      resolvePromise(child);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      rejectPromise(
        code === 1
          ? options.busy()
          : modelConfigError(
              "OSINARA_MODEL_CONFIG_LOCK_FAILED",
              `Процесс ${FLOCK_PATH} завершился с кодом ${String(code)} до получения lock`,
            ),
      );
    });
  });
}

function releaseFailed(): ModelConfigError {
  return modelConfigError(
    "OSINARA_MODEL_CONFIG_LOCK_RELEASE_FAILED",
    "Операция завершена, но kernel lock не удалось освободить; проверьте процесс-владелец lock-файла",
  );
}

export async function holdKernelLock(options: KernelLockOptions): Promise<KernelLockRelease> {
  const child = await spawnHolder(options);
  const release = async () => {
    // A holder that already exited lost the lock; its exit event has passed and will not come again.
    if (child.exitCode !== null || child.signalCode !== null) throw releaseFailed();
    try {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        child.once("error", rejectPromise);
        child.once("exit", (code) => {
          if (code === 0) resolvePromise();
          else rejectPromise(new Error(`lock holder exited with code ${String(code)}`));
        });
        child.stdin?.end();
      });
    } catch {
      throw releaseFailed();
    }
  };
  return Object.assign(release, { holderPid: child.pid });
}
