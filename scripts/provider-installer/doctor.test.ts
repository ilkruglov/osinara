/**
 * `osinara doctor` with a command and a release of different versions (plan
 * 2026-12-06-installer-and-commands and its review).
 *
 * Constructs covered:
 * - `runDoctor`: the installation checks run whatever the versions; a mismatch is a warning on
 *   success, and on a failed check the error names the mismatch first, so an old command facing a
 *   config field newer than itself points at its own age; an older and a newer command are told
 *   apart.
 */
import { describe, expect, it, vi } from "vitest";

import { InstallerError } from "./errors.js";
import { runDoctor } from "./doctor.js";

const CHECKED = { address: "https://x", model: "m", provider: "deepseek" };

describe("runDoctor", () => {
  it("names an old command first when the installation check fails on a newer config", async () => {
    const checkInstallation = vi
      .fn()
      .mockRejectedValue(new InstallerError("OSINARA_MODEL_CONFIG_INVALID", "unknown field"));

    const failure = runDoctor({
      checkInstallation,
      commandUpdatesItself: async () => false,
      commandVersion: "1.8.75",
      readReleaseVersion: async () => "1.8.76",
    });

    await expect(failure).rejects.toMatchObject({
      code: "OSINARA_DOCTOR_COMMAND_VERSION_MISMATCH",
    });
    await expect(failure).rejects.toThrow(
      /1\.8\.75.*старше.*1\.8\.76.*OSINARA_MODEL_CONFIG_INVALID/su,
    );
    expect(checkInstallation).toHaveBeenCalledOnce();
  });

  it("runs the checks for an old command and warns when they pass", async () => {
    await expect(
      runDoctor({
        checkInstallation: async () => CHECKED,
        commandUpdatesItself: async () => true,
        commandVersion: "1.8.75",
        readReleaseVersion: async () => "1.8.76",
      }),
    ).resolves.toMatchObject({
      code: "OSINARA_DOCTOR_WARNING",
      warning: expect.stringMatching(
        /DEPLOY_CLI_UPDATE_FAILED.*DEPLOY_CLI_UPDATE_INTERRUPTED/su,
      ) as unknown,
    });
  });

  it("tells a command newer than the release from an old one", async () => {
    await expect(
      runDoctor({
        checkInstallation: async () => CHECKED,
        commandUpdatesItself: async () => true,
        commandVersion: "1.9.0",
        readReleaseVersion: async () => "1.8.76",
      }),
    ).resolves.toMatchObject({ warning: expect.stringContaining("новее") as unknown });
  });

  it("reports both versions for a matching command", async () => {
    await expect(
      runDoctor({
        checkInstallation: async () => CHECKED,
        commandUpdatesItself: async () => true,
        commandVersion: "1.8.76",
        readReleaseVersion: async () => "1.8.76",
      }),
    ).resolves.toEqual({
      ...CHECKED,
      code: "OSINARA_DOCTOR_OK",
      commandUpdatesItself: true,
      commandVersion: "1.8.76",
      version: "1.8.76",
    });
  });
});
