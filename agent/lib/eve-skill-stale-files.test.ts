/**
 * Files a dynamic skill no longer carries: a test of the vendored Eve skill lifecycle.
 *
 * Constructs covered:
 * - `dispatchDynamicSkillEvent`: a file a skill's new version dropped is removed from the sandbox
 *   (the package is written over the old one, and the dropped reference stayed readable); a file
 *   the skill keeps is not removed, and a session whose manifest predates the file list removes
 *   nothing it cannot name.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { beforeAll, describe, expect, it, vi } from "vitest";

interface Lifecycle {
  dispatchDynamicSkillEvent(input: {
    ctx: unknown;
    event: { type: string };
    messages: unknown[];
    resolvers: unknown[];
  }): Promise<void>;
}

const vendored = async <T>(path: string): Promise<T> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- vendored JavaScript without types
  (await import(pathToFileURL(resolve(`vendor/eve/dist/src/${path}`)).href)) as T;

let lifecycle: Lifecycle;
let keys: { DynamicSkillManifestKey: object; SandboxKey: object };

// The vendored runtime is slow to load beside the whole suite: once, with its own time limit.
beforeAll(async () => {
  lifecycle = await vendored<Lifecycle>("context/dynamic-skill-lifecycle.js");
  keys = await vendored<typeof keys>("context/keys.js");
}, 60_000);

function harness(manifest?: Record<string, unknown>) {
  const { dispatchDynamicSkillEvent } = lifecycle;
  const sandbox = {
    removePath: vi.fn(async (_request: { path: string }) => undefined),
    run: vi.fn(async () => ({ exitCode: 0, stdout: "/tmp/home\n" })),
    writeBinaryFile: vi.fn(async (_request: { path: string }) => undefined),
  };
  const state = new Map<object, unknown>();
  if (manifest) state.set(keys.DynamicSkillManifestKey, manifest);
  const ctx = {
    get: (key: object) => state.get(key),
    require: (key: object) => {
      if (key !== keys.SandboxKey) throw new Error("unexpected context key");
      return { get: async () => sandbox };
    },
    set: (key: object, value: unknown) => void state.set(key, value),
    setVirtualContext: (key: object, value: unknown) => void state.set(key, value),
  };
  const turn = async (files: Record<string, string>) => {
    sandbox.removePath.mockClear();
    sandbox.writeBinaryFile.mockClear();
    await dispatchDynamicSkillEvent({
      ctx,
      event: { type: "turn.started" },
      messages: [],
      resolvers: [
        {
          eventNames: ["turn.started"],
          events: {
            "turn.started": async () => ({
              digest: { description: "Сводка", files, markdown: "# Сводка" },
            }),
          },
          slug: "authored",
        },
      ],
    });
    return {
      removed: sandbox.removePath.mock.calls.map(([request]) => request.path),
      written: sandbox.writeBinaryFile.mock.calls.map(([request]) => request.path).sort(),
    };
  };
  return { turn };
}

const ROOT = "/tmp/home/.agents/skills/digest";

describe("Eve dynamic skill files", () => {
  it("removes a file the skill's new version no longer carries", async () => {
    const { turn } = harness();

    await expect(
      turn({ "references/method.md": "метод", "references/old.md": "старое" }),
    ).resolves.toEqual({
      removed: [],
      written: [`${ROOT}/SKILL.md`, `${ROOT}/references/method.md`, `${ROOT}/references/old.md`],
    });
    await expect(turn({ "references/method.md": "метод" })).resolves.toEqual({
      removed: [`${ROOT}/references/old.md`],
      written: [`${ROOT}/SKILL.md`, `${ROOT}/references/method.md`],
    });
    // Nothing left to remove on the turns after.
    await expect(turn({ "references/method.md": "метод" })).resolves.toMatchObject({
      removed: [],
    });
  });

  it("removes nothing for a session whose manifest does not list the files yet", async () => {
    const { turn } = harness({ authored: [{ description: "Сводка", name: "digest" }] });

    await expect(turn({ "references/method.md": "метод" })).resolves.toMatchObject({
      removed: [],
    });
  });
});
