/**
 * Osinara CLI routing tests.
 *
 * Constructs covered:
 * - `runCli`: routes every declared command through an explicit adapter.
 * - Unavailable operational adapters and unknown commands return stable non-success codes.
 * - Help names every command with its arguments; a model config error keeps its code; any other
 *   failure is `OSINARA_CLI_UNEXPECTED_ERROR` without the exception's text (plan
 *   2026-12-06-installer-and-commands).
 * - The source entrypoint starts without the build's release constants (`--help` from source).
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { runCli } from "./cli.js";
import { modelConfigError } from "../model-config/errors.js";
import { InstallerError } from "./errors.js";

describe("osinara CLI routing", () => {
  it.each([
    "install",
    "status",
    "config",
    "features",
    "doctor",
    "logs",
    "restart",
    "owner-bootstrap",
  ] as const)("routes %s to its injected command adapter", async (command) => {
    const writeError = vi.fn();
    const writeOutput = vi.fn();
    const operation = vi.fn().mockResolvedValue({ code: "TEST_OK", message: command });

    await expect(
      runCli([command], {
        operations: { [command]: operation },
        writeError,
        writeOutput,
      }),
    ).resolves.toBe(0);
    expect(operation).toHaveBeenCalledWith([]);
    expect(writeOutput).toHaveBeenCalledWith(JSON.stringify({ code: "TEST_OK", message: command }));
  });

  it("does not claim success when an operational adapter is unavailable", async () => {
    const writeError = vi.fn();

    await expect(
      runCli(["status"], { operations: {}, writeError, writeOutput: vi.fn() }),
    ).resolves.toBe(1);
    expect(writeError).toHaveBeenCalledWith(
      expect.stringContaining("OSINARA_CLI_OPERATION_UNAVAILABLE"),
    );
  });

  it("preserves a stable installer error code at the CLI boundary", async () => {
    const writeError = vi.fn();

    await expect(
      runCli(["install"], {
        operations: {
          install: vi
            .fn()
            .mockRejectedValue(
              new InstallerError(
                "OSINARA_INSTALL_RELEASE_ASSETS_UNAVAILABLE",
                "Для установки отсутствуют release assets",
              ),
            ),
        },
        writeError,
        writeOutput: vi.fn(),
      }),
    ).resolves.toBe(1);
    expect(writeError).toHaveBeenCalledWith(
      "OSINARA_INSTALL_RELEASE_ASSETS_UNAVAILABLE: Для установки отсутствуют release assets",
    );
  });

  it("keeps the code of a model config error", async () => {
    const writeError = vi.fn();

    await expect(
      runCli(["status"], {
        operations: {
          status: vi
            .fn()
            .mockRejectedValue(
              modelConfigError("OSINARA_MODEL_CONFIG_INVALID", "Конфигурация модели некорректна"),
            ),
        },
        writeError,
        writeOutput: vi.fn(),
      }),
    ).resolves.toBe(1);
    expect(writeError).toHaveBeenCalledWith(
      "OSINARA_MODEL_CONFIG_INVALID: Конфигурация модели некорректна",
    );
  });

  it("names any other failure without the exception's text", async () => {
    const writeError = vi.fn();

    await expect(
      runCli(["doctor"], {
        operations: { doctor: vi.fn().mockRejectedValue(new Error("ENOENT /opt/osinara/secret")) },
        writeError,
        writeOutput: vi.fn(),
      }),
    ).resolves.toBe(1);
    expect(writeError).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^OSINARA_CLI_UNEXPECTED_ERROR: /u),
    );
    expect(writeError.mock.calls[0]?.[0]).not.toContain("secret");
  });

  it("names every command with its arguments in the help", async () => {
    const writeOutput = vi.fn();

    await runCli(["--help"], { operations: {}, writeError: vi.fn(), writeOutput });

    const help = String(writeOutput.mock.calls[0]?.[0]);
    for (const command of ["install", "status", "doctor", "restart", "config", "features"]) {
      expect(help).toContain(`osinara ${command}`);
    }
    expect(help).toContain("osinara logs [N]");
    expect(help).toContain("osinara owner-bootstrap");
  });

  it("prints usage for help and rejects unknown commands", async () => {
    const writeOutput = vi.fn();
    await expect(
      runCli(["help"], { operations: {}, writeError: vi.fn(), writeOutput }),
    ).resolves.toBe(0);
    expect(writeOutput).toHaveBeenCalledWith(expect.stringContaining("osinara install"));

    const writeError = vi.fn();
    await expect(
      runCli(["destroy"], { operations: {}, writeError, writeOutput: vi.fn() }),
    ).resolves.toBe(2);
    expect(writeError).toHaveBeenCalledWith(expect.stringContaining("OSINARA_CLI_COMMAND_INVALID"));
  });

  it("starts from source without the build's release constants", { timeout: 60_000 }, () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", resolve("scripts/provider-installer/osinara.ts"), "--help"],
      { encoding: "utf8", env: { ...process.env, TSX_DISABLE_CACHE: "1" } },
    );

    expect(result.stderr).not.toContain("ReferenceError");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("osinara features");
  });
});
