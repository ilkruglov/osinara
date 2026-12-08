/**
 * Production model configuration dependency tests.
 *
 * Constructs covered:
 * - Canonical production paths, including the durable journal, are exact and immutable.
 * - Production operations fail before filesystem access when the caller is not root.
 * - The update exclusion takes the deploy controller's own lock file, so a running update refuses;
 *   checked against a real second `flock` holder.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createProductionModelConfigDependencies,
  DEPLOY_CONTROLLER_LOCK_PATH,
  PRODUCTION_MODEL_CONFIG_PATHS,
} from "./production.js";
import { modelConfigError } from "./errors.js";
import { holdKernelLock } from "./kernel-lock.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("production model configuration dependencies", () => {
  it("pins the exact host files and lock path", () => {
    expect(PRODUCTION_MODEL_CONFIG_PATHS).toEqual({
      configPath: "/opt/osinara/agent-model-providers.json",
      envPath: "/opt/osinara/.env",
      journalPath: "/opt/osinara/.model-config.transaction",
      lockPath: "/opt/osinara/.model-config.lock",
    });
    expect(Object.isFrozen(PRODUCTION_MODEL_CONFIG_PATHS)).toBe(true);
  });

  it("excludes an update by the deploy controller's lock file", async () => {
    const common = await readFile(
      new URL("../production-deploy/common.sh", import.meta.url),
      "utf8",
    );

    expect(common).toContain(`readonly LOCK_FILE="${DEPLOY_CONTROLLER_LOCK_PATH}"`);
  });

  it("requires root before allowing controller filesystem operations", () => {
    vi.spyOn(process, "getuid").mockReturnValue(1000);
    vi.spyOn(process, "getgid").mockReturnValue(1000);
    const dependencies = createProductionModelConfigDependencies({
      health: vi.fn(),
      preflight: vi.fn(),
      restart: vi.fn(),
    });

    expect(() => dependencies.assertRoot()).toThrow("OSINARA_MODEL_CONFIG_ROOT_REQUIRED");
  });

  it("refuses while another process holds the update lock and takes it once free", async () => {
    const directory = await mkdtemp(join(tmpdir(), "osinara-update-lock-"));
    const path = join(directory, "deploy.lock");
    try {
      const update = await holdKernelLock({
        busy: () => modelConfigError("TEST_BUSY", "busy"),
        target: path,
      });
      const dependencies = createProductionModelConfigDependencies(
        { health: vi.fn(), preflight: vi.fn(), restart: vi.fn() },
        { path, waitSeconds: 1 },
      );

      await expect(dependencies.excludeUpdate()).rejects.toMatchObject({
        code: "OSINARA_SETTINGS_UPDATE_RUNNING",
      });
      await update();
      const release = await dependencies.excludeUpdate();
      await release();
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("waits through a lock the deploy controller holds for a moment", async () => {
    const directory = await mkdtemp(join(tmpdir(), "osinara-update-lock-"));
    const path = join(directory, "deploy.lock");
    try {
      const poll = await holdKernelLock({
        busy: () => modelConfigError("TEST_BUSY", "busy"),
        target: path,
      });
      setTimeout(() => void poll(), 500);
      const dependencies = createProductionModelConfigDependencies(
        { health: vi.fn(), preflight: vi.fn(), restart: vi.fn() },
        { path, waitSeconds: 5 },
      );

      const release = await dependencies.excludeUpdate();
      await release();
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });
});
