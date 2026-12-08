/**
 * The installer's answer about the `osinara` command's layout (review of plan
 * 2026-12-06-installer-and-commands).
 *
 * Constructs covered:
 * - A successful install whose command could not move under /opt/osinara/bin says so in its JSON
 *   result: the command works but will not update itself; a moved command adds no warning.
 */
import { describe, expect, it, vi } from "vitest";

import { runInteractiveInstaller } from "./installer.js";
import { dependencies } from "./installer.test-support.js";

function installed(commandUpdatesItself: boolean) {
  return dependencies({
    executeInstallation: vi.fn().mockResolvedValue({
      bootstrapCode: "bootstrap_secret-123",
      bootstrapExpiresAt: "2026-08-12T12:15:00.000Z",
      commandUpdatesItself,
    }),
  });
}

describe("installer answer about the command", () => {
  it("warns that the command will not update itself when it could not move", async () => {
    const result = await runInteractiveInstaller(installed(false));

    expect(result).toMatchObject({
      commandUpdatesItself: false,
      warning: expect.stringContaining("не будет обновляться") as unknown,
    });
  });

  it("adds no warning when the command moved", async () => {
    const result = await runInteractiveInstaller(installed(true));

    expect(result.commandUpdatesItself).toBe(true);
    expect(result).not.toHaveProperty("warning");
  });
});
