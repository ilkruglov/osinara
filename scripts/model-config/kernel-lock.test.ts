/**
 * Kernel lock holder tests (plan 2026-12-06-installer-and-commands).
 *
 * Constructs covered:
 * - `holdKernelLock` on a path: a second holder of the same file gets the caller's busy error, the
 *   lock is free again after release, and a missing lock file is created (the deploy controller's
 *   lock in `/run/lock` exists only once an update has run).
 * - With a wait, a lock held for a moment (the deploy controller's minute poll) is taken once free;
 *   a lock still held after the wait is the busy error.
 * - Releasing a lock whose holder has already died resolves instead of waiting forever.
 */
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { modelConfigError } from "./errors.js";
import { holdKernelLock } from "./kernel-lock.js";

const directories: string[] = [];

async function lockPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "osinara-kernel-lock-"));
  directories.push(directory);
  return join(directory, "update.lock");
}

function busy() {
  return modelConfigError("OSINARA_SETTINGS_UPDATE_RUNNING", "Идёт обновление Мии");
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("holdKernelLock", () => {
  it("refuses a second holder of the same file with the caller's busy error", async () => {
    const path = await lockPath();
    const release = await holdKernelLock({ busy, target: path });

    await expect(holdKernelLock({ busy, target: path })).rejects.toMatchObject({
      code: "OSINARA_SETTINGS_UPDATE_RUNNING",
    });

    await release();
    const again = await holdKernelLock({ busy, target: path });
    await again();
  });

  it("creates a missing lock file", async () => {
    const path = await lockPath();

    const release = await holdKernelLock({ busy, target: path });
    await release();

    await expect(stat(path)).resolves.toBeDefined();
  });

  it("waits for a lock held for a moment and takes it once free", async () => {
    const path = await lockPath();
    const first = await holdKernelLock({ busy, target: path });
    setTimeout(() => void first(), 300);

    const second = await holdKernelLock({ busy, target: path, waitSeconds: 5 });
    await second();
  });

  it("is busy when the lock is still held after the wait", async () => {
    const path = await lockPath();
    const first = await holdKernelLock({ busy, target: path });

    await expect(holdKernelLock({ busy, target: path, waitSeconds: 1 })).rejects.toMatchObject({
      code: "OSINARA_SETTINGS_UPDATE_RUNNING",
    });
    await first();
  });

  it("releases a lock whose holder has already died", { timeout: 5_000 }, async () => {
    const path = await lockPath();
    const release = await holdKernelLock({ busy, target: path });
    process.kill(release.holderPid as number, "SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 200));

    await expect(release()).rejects.toMatchObject({
      code: "OSINARA_MODEL_CONFIG_LOCK_RELEASE_FAILED",
    });
  });
});
