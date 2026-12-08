/**
 * Byte-preserving `.env` edits (plan 2026-12-06-installer-and-commands).
 *
 * Constructs covered:
 * - `setEnvironmentAssignments`: replaces, removes, and appends exact assignments in the installer's
 *   single-quoted format, keeping every unrelated byte and line ending.
 * - `readEnvironmentAssignments`: reads quoted and bare values of the named variables only.
 * - Duplicates and values a single-quoted line cannot carry fail before anything is written.
 * - Only the installer's own format (second review round of plan 2026-12-06-installer-and-commands):
 *   comments, blank lines, `NAME='value'` and `NAME=value` with a printable ASCII bare value; any
 *   other line is refused with its line number.
 */
import { describe, expect, it } from "vitest";

import { readEnvironmentAssignments, setEnvironmentAssignments } from "./environment.js";

const SOURCE = Buffer.from(
  "DATABASE_URL='postgres://x'\r\nFAL_KEY='old:key'\r\nBINARY='\xff'\r\nBROWSERLESS_API_KEY=bare\r\n",
  "latin1",
);

describe("setEnvironmentAssignments", () => {
  it("replaces, removes and appends assignments and keeps the other bytes", () => {
    const result = setEnvironmentAssignments(SOURCE, {
      BROWSERLESS_API_KEY: null,
      FAL_IMAGE_MODEL: "seedream-5.5",
      FAL_KEY: "new:key",
    });

    expect(result).toEqual(
      Buffer.from(
        "DATABASE_URL='postgres://x'\r\nFAL_KEY='new:key'\r\nBINARY='\xff'\r\nFAL_IMAGE_MODEL='seedream-5.5'\r\n",
        "latin1",
      ),
    );
  });

  it("refuses a duplicated assignment it would have to edit", () => {
    const source = Buffer.from("FAL_KEY='a'\nFAL_KEY='b'\n");

    expect(() => setEnvironmentAssignments(source, { FAL_KEY: "c" })).toThrow(
      "OSINARA_MODEL_CONFIG_ENV_DUPLICATE",
    );
  });

  it.each(["with space", "quote'inside", "", "line\nbreak", "ends\\"])(
    "refuses a value a single-quoted line cannot carry: %j",
    (value) => {
      expect(() => setEnvironmentAssignments(SOURCE, { FAL_KEY: value })).toThrow(
        "OSINARA_MODEL_CONFIG_CREDENTIAL_INVALID",
      );
    },
  );
});

describe("readEnvironmentAssignments", () => {
  it("reads quoted and bare values of the named variables only", () => {
    expect(
      readEnvironmentAssignments(SOURCE, ["FAL_KEY", "BROWSERLESS_API_KEY", "FAL_IMAGE_MODEL"]),
    ).toEqual({ BROWSERLESS_API_KEY: "bare", FAL_KEY: "old:key" });
  });
});

describe("only the installer's own .env format", () => {
  it("accepts quoted and bare values, comments, blank lines and CRLF endings", () => {
    const source = Buffer.from(
      "# written by the installer\r\n\r\nKEY='a$b:c/d'\r\nBARE=postgres://x\r\nEMPTY=\r\n",
    );

    expect(readEnvironmentAssignments(source, ["KEY", "BARE", "EMPTY"])).toEqual({
      BARE: "postgres://x",
      EMPTY: "",
      KEY: "a$b:c/d",
    });
  });

  it.each([
    ["a NAME: value line", "KEY: old-key\n"],
    ["a byte order mark", "\uFEFFKEY='old-key'\n"],
    ["a comment after a value", "KEY=false # disabled\n"],
    ["two assignments on one line", "A='x' B=y\n"],
    ["a reference to another variable", "KEY=${OTHER}\n"],
    ["an export prefix", "export KEY='x'\n"],
    ["a dotted name", "A.NOTE='x'\n"],
    ["a quote spanning lines", "NOTE='first\nKEY=fake\nlast'\n"],
    ["an escaped quote", "NOTE='it\\'s'\n"],
    ["a double-quoted value", 'KEY="x"\n'],
    ["a no-break space around a bare value", "KEY=ab\u00a0\n"],
  ])("refuses %s with the line number", (_case, text) => {
    const source = Buffer.from(text);

    expect(() => readEnvironmentAssignments(source, ["KEY"])).toThrow(
      /OSINARA_MODEL_CONFIG_ENV_UNSUPPORTED: .*строк[еаи] 1/u,
    );
    expect(() => setEnvironmentAssignments(source, { KEY: "new" })).toThrow(
      "OSINARA_MODEL_CONFIG_ENV_UNSUPPORTED",
    );
  });
});
