/**
 * The command's own version (plan 2026-12-06-installer-and-commands, second review round).
 *
 * Constructs covered:
 * - `requireCommandVersion`: the release the build defined, or `OSINARA_CLI_BUILD_REQUIRED` when the
 *   command runs from source without it (doctor compares it with the installed release).
 */
import { describe, expect, it } from "vitest";

import { requireCommandVersion } from "./command-version.js";

describe("requireCommandVersion", () => {
  it("returns the version the build defined", () => {
    expect(requireCommandVersion("1.8.76")).toBe("1.8.76");
  });

  it("names a run from source instead of failing on an undefined constant", () => {
    expect(() => requireCommandVersion(undefined)).toThrow("OSINARA_CLI_BUILD_REQUIRED");
  });
});
