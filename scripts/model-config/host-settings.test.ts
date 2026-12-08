/**
 * Host settings transaction tests (plan 2026-12-06-installer-and-commands).
 *
 * Constructs covered:
 * - `applyHostSettings`: the candidate is built from the active files under the lock, and exactly
 *   the services the change names are recreated, on apply and on rollback.
 * - Recovery recreates the services an interrupted change recorded; a journal written before
 *   services were recorded is an agent-only change.
 * - A running update (the deploy controller's lock) refuses a change and leaves files untouched;
 *   reading the configuration needs no update lock.
 * - `applyModelConfiguration` takes the config as a function of the active one.
 * - `readHostSettings` returns the active files after recovering an interrupted change.
 * - `runExclusively` runs an operation (`osinara restart`) under both locks after recovery, and not
 *   at all while an update runs.
 */
import { describe, expect, it, vi } from "vitest";

import {
  applyHostSettings,
  applyModelConfiguration,
  getCurrentModelSelection,
  readHostSettings,
  runExclusively,
} from "./controller.js";
import {
  createDependencies,
  paths,
  previousConfig,
  previousEnv,
  transactionJournalBytes,
  validConfig,
} from "./controller.test-support.js";
import { modelConfigError } from "./errors.js";

const FEATURE_LINE = Buffer.from("FAL_KEY='fal-key'\n");
const SANDBOX_SERVICES = ["agent", "sandbox-runner", "sandbox-egress-proxy"] as const;

function updateRunning(): Error {
  return modelConfigError("OSINARA_SETTINGS_UPDATE_RUNNING", "Идёт обновление Мии");
}

describe("host settings transaction", () => {
  it("builds the candidate from the active files and recreates exactly its services", async () => {
    const { dependencies, files } = createDependencies();
    const build = vi.fn(({ config, env }: { config: Buffer; env: Buffer }) => ({
      config,
      env: Buffer.concat([env, FEATURE_LINE]),
    }));

    await applyHostSettings(dependencies, { build, services: SANDBOX_SERVICES });

    expect(build).toHaveBeenCalledWith({ config: previousConfig, env: previousEnv });
    expect(files.files.get(paths.envPath)).toEqual(Buffer.concat([previousEnv, FEATURE_LINE]));
    expect(files.files.get(paths.configPath)).toEqual(previousConfig);
    expect(dependencies.restart).toHaveBeenCalledExactlyOnceWith(SANDBOX_SERVICES);
    expect(files.files.has(paths.journalPath)).toBe(false);
  });

  it("rolls back by recreating the same services when health fails", async () => {
    const { dependencies, files } = createDependencies({
      health: vi.fn().mockRejectedValueOnce(new Error("unhealthy")).mockResolvedValue(undefined),
    });

    await expect(
      applyHostSettings(dependencies, {
        build: ({ config, env }) => ({ config, env: Buffer.concat([env, FEATURE_LINE]) }),
        services: SANDBOX_SERVICES,
      }),
    ).rejects.toMatchObject({ code: "OSINARA_MODEL_CONFIG_APPLY_FAILED" });

    expect(vi.mocked(dependencies.restart).mock.calls).toEqual([
      [SANDBOX_SERVICES],
      [SANDBOX_SERVICES],
    ]);
    expect(files.files.get(paths.envPath)).toEqual(previousEnv);
  });

  it("recovers an interrupted change by recreating the services its journal names", async () => {
    const candidateEnv = Buffer.from("MODEL_API_KEY='new-model-key'\nFAL_KEY='fal-key'\n");
    const { dependencies, files } = createDependencies();
    files.files.set(paths.configPath, validConfig);
    files.files.set(paths.envPath, candidateEnv);
    files.files.set(
      paths.journalPath,
      transactionJournalBytes("activation_started", candidateEnv, ["agent", "sandbox-runner"]),
    );

    await getCurrentModelSelection(dependencies);

    expect(dependencies.restart).toHaveBeenCalledExactlyOnceWith(["agent", "sandbox-runner"]);
    expect(files.files.get(paths.configPath)).toEqual(previousConfig);
    expect(files.files.get(paths.envPath)).toEqual(previousEnv);
  });

  it("reads a journal written before services were recorded as an agent-only change", async () => {
    const candidateEnv = Buffer.from("MODEL_API_KEY='new-model-key'\n");
    const { dependencies, files } = createDependencies();
    files.files.set(paths.configPath, validConfig);
    files.files.set(paths.envPath, candidateEnv);
    files.files.set(paths.journalPath, transactionJournalBytes("activation_started", candidateEnv));

    await getCurrentModelSelection(dependencies);

    expect(dependencies.restart).toHaveBeenCalledExactlyOnceWith(["agent"]);
  });

  it("refuses while an update holds the deploy lock and changes nothing", async () => {
    const { dependencies, files } = createDependencies({
      excludeUpdate: vi.fn().mockRejectedValue(updateRunning()),
    });

    await expect(
      applyHostSettings(dependencies, {
        build: ({ config, env }) => ({ config, env: Buffer.concat([env, FEATURE_LINE]) }),
        services: ["agent"],
      }),
    ).rejects.toMatchObject({ code: "OSINARA_SETTINGS_UPDATE_RUNNING" });

    expect(files.files.get(paths.envPath)).toEqual(previousEnv);
    expect(dependencies.restart).not.toHaveBeenCalled();
    expect(files.locked).toBe(false);
  });

  it("does not recover an interrupted change while an update is running", async () => {
    const candidateEnv = Buffer.from("MODEL_API_KEY='new-model-key'\n");
    const { dependencies, files } = createDependencies({
      excludeUpdate: vi.fn().mockRejectedValue(updateRunning()),
    });
    files.files.set(paths.configPath, validConfig);
    files.files.set(paths.envPath, candidateEnv);
    files.files.set(paths.journalPath, transactionJournalBytes("activation_started", candidateEnv));

    await expect(getCurrentModelSelection(dependencies)).rejects.toMatchObject({
      code: "OSINARA_SETTINGS_UPDATE_RUNNING",
    });
    expect(dependencies.restart).not.toHaveBeenCalled();
    expect(files.files.get(paths.envPath)).toEqual(candidateEnv);
  });

  it("reads the configuration during an update without taking the update lock", async () => {
    const excludeUpdate = vi.fn().mockRejectedValue(updateRunning());
    const { dependencies } = createDependencies({ excludeUpdate });

    await expect(getCurrentModelSelection(dependencies)).resolves.toMatchObject({
      primaryModelId: "deepseek-v4-flash",
    });
    expect(excludeUpdate).not.toHaveBeenCalled();
  });

  it("holds the update lock through the change and releases it after", async () => {
    const events: string[] = [];
    const { dependencies } = createDependencies({
      excludeUpdate: vi.fn(async () => {
        events.push("update-lock");
        return async () => {
          events.push("update-unlock");
        };
      }),
      restart: vi.fn(async () => {
        events.push("restart");
      }),
    });

    await applyHostSettings(dependencies, {
      build: ({ config, env }) => ({ config, env }),
      services: ["agent"],
    });

    expect(events).toEqual(["update-lock", "restart", "update-unlock"]);
  });

  it("applies a model config computed from the active one", async () => {
    const { dependencies, files } = createDependencies();
    const configBytes = vi.fn(() => validConfig);

    await applyModelConfiguration(dependencies, { configBytes, modelApiKey: "new-model-key" });

    expect(configBytes).toHaveBeenCalledWith(previousConfig);
    expect(files.files.get(paths.configPath)).toEqual(validConfig);
    expect(dependencies.restart).toHaveBeenCalledExactlyOnceWith(["agent"]);
  });

  it("reads the active files after recovering an interrupted change", async () => {
    const candidateEnv = Buffer.from("MODEL_API_KEY='new-model-key'\n");
    const { dependencies, files } = createDependencies();
    files.files.set(paths.configPath, validConfig);
    files.files.set(paths.envPath, candidateEnv);
    files.files.set(paths.journalPath, transactionJournalBytes("activation_started", candidateEnv));

    await expect(readHostSettings(dependencies)).resolves.toEqual({
      config: previousConfig,
      env: previousEnv,
    });
    expect(files.locked).toBe(false);
  });

  it("releases the settings lock even when releasing the update lock fails", async () => {
    const { dependencies, files } = createDependencies({
      excludeUpdate: vi.fn(async () => async () => {
        throw modelConfigError("OSINARA_MODEL_CONFIG_LOCK_RELEASE_FAILED", "lock holder failed");
      }),
    });

    await expect(
      applyHostSettings(dependencies, {
        build: ({ config, env }) => ({ config, env }),
        services: ["agent"],
      }),
    ).rejects.toMatchObject({ code: "OSINARA_MODEL_CONFIG_LOCK_RELEASE_FAILED" });
    expect(files.locked).toBe(false);
  });

  it("returns the files it applied, built under the lock", async () => {
    const { dependencies } = createDependencies();

    const applied = await applyHostSettings(dependencies, {
      build: ({ config, env }) => ({ config, env: Buffer.concat([env, FEATURE_LINE]) }),
      services: ["agent"],
    });

    expect(applied.files.env).toEqual(Buffer.concat([previousEnv, FEATURE_LINE]));
    expect(applied.files.config).toEqual(previousConfig);
    expect(applied.config.agent.models.primary.id).toBe("deepseek-v4-flash");
  });

  it("runs an operation under both locks after recovering an interrupted change", async () => {
    const events: string[] = [];
    const candidateEnv = Buffer.from("MODEL_API_KEY='new-model-key'\n");
    const { dependencies, files } = createDependencies({
      excludeUpdate: vi.fn(async () => {
        events.push("update-lock");
        return async () => {
          events.push("update-unlock");
        };
      }),
      restart: vi.fn(async () => {
        events.push("recovery-restart");
      }),
    });
    files.files.set(paths.configPath, validConfig);
    files.files.set(paths.envPath, candidateEnv);
    files.files.set(paths.journalPath, transactionJournalBytes("activation_started", candidateEnv));

    await runExclusively(dependencies, async () => {
      events.push(files.locked ? "operation-under-lock" : "operation-unlocked");
    });

    expect(events).toEqual([
      "update-lock",
      "recovery-restart",
      "operation-under-lock",
      "update-unlock",
    ]);
    expect(files.files.get(paths.envPath)).toEqual(previousEnv);
  });

  it("does not run the operation while an update is running", async () => {
    const operation = vi.fn();
    const { dependencies } = createDependencies({
      excludeUpdate: vi.fn().mockRejectedValue(updateRunning()),
    });

    await expect(runExclusively(dependencies, operation)).rejects.toMatchObject({
      code: "OSINARA_SETTINGS_UPDATE_RUNNING",
    });
    expect(operation).not.toHaveBeenCalled();
  });

  it("rolls back a change that failed between its two renames without restarting anything", async () => {
    const { dependencies, files } = createDependencies();
    files.commitError = { error: new Error("rename failed"), path: paths.envPath };

    await expect(
      applyHostSettings(dependencies, {
        build: ({ env }) => ({ config: validConfig, env: Buffer.concat([env, FEATURE_LINE]) }),
        services: SANDBOX_SERVICES,
      }),
    ).rejects.toMatchObject({ code: "OSINARA_MODEL_CONFIG_APPLY_FAILED" });

    expect(dependencies.restart).not.toHaveBeenCalled();
    expect(files.files.get(paths.configPath)).toEqual(previousConfig);
    expect(files.files.get(paths.envPath)).toEqual(previousEnv);
    expect(files.files.has(paths.journalPath)).toBe(false);
  });

  it("restarts the sandbox pair when a crash left only a new Browserless key behind", async () => {
    const candidateEnv = Buffer.concat([previousEnv, Buffer.from("BROWSERLESS_API_KEY='k'\n")]);
    const { dependencies, files } = createDependencies();
    files.files.set(paths.envPath, candidateEnv);
    files.files.set(
      paths.journalPath,
      transactionJournalBytes("prepared", candidateEnv, SANDBOX_SERVICES, previousConfig),
    );

    await getCurrentModelSelection(dependencies);

    expect(dependencies.restart).toHaveBeenCalledExactlyOnceWith(SANDBOX_SERVICES);
    expect(files.files.get(paths.envPath)).toEqual(previousEnv);
  });

  it("accepts the model config with mode 0644 or 0600 and the env file with 0600 only", async () => {
    const { dependencies, files } = createDependencies();

    await getCurrentModelSelection(dependencies);

    expect(files.operations).toContain(`assert:${paths.configPath}:644|600`);
    expect(files.operations).toContain(`assert:${paths.envPath}:600`);
  });
});
