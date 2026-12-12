/**
 * Sandbox write memo tests.
 *
 * Constructs covered:
 * - Identical skill package bytes count as already written for the same container run.
 * - A new container run, changed bytes, an unknown storage or run and workspace paths never hit.
 * - Staging directory creation is remembered per container generation.
 * - A removed path is forgotten with everything under it, in its storage only, so the same bytes are
 *   written again there; `skillStorage` names the volume behind a path or the container run.
 */
import { describe, expect, it } from "vitest";

import { createSandboxWriteMemo, isSkillPackagePath, skillStorage } from "./sandbox-write-memo.js";

const SKILL_PATH = "/tmp/home/.agents/skills/auto-analyst/SKILL.md";
const CONTENT = new TextEncoder().encode("---\nname: auto-analyst\n---\n");

describe("isSkillPackagePath", () => {
  it.each([
    "/tmp/home/.agents/skills/auto-analyst/SKILL.md",
    "/tmp/home/.agents/skills/imagegen/references/prompt.md",
    "/workspace/skills/policy-finance-analyst/SKILL.md",
  ])("accepts the skill package path %s", (path) => {
    expect(isSkillPackagePath(path)).toBe(true);
  });

  it.each([
    "/workspace/group/report.md",
    "/tmp/home/notes.md",
    "/workspace/personal/.agents/skillset/SKILL.md",
  ])("rejects the workspace path %s", (path) => {
    expect(isSkillPackagePath(path)).toBe(false);
  });
});

describe("createSandboxWriteMemo", () => {
  const RUN = "container-1 2026-09-10T10:00:00Z";
  const VOLUME = "volume tools 11111111-1111-4111-8111-111111111111";

  it("remembers one skill file per container run", () => {
    const memo = createSandboxWriteMemo();

    expect(memo.hasSkillFile(RUN, RUN, SKILL_PATH, CONTENT)).toBe(false);
    memo.rememberSkillFile(RUN, RUN, SKILL_PATH, CONTENT);

    expect(memo.hasSkillFile(RUN, RUN, SKILL_PATH, CONTENT)).toBe(true);
  });

  // Restricted `$HOME` is a tmpfs: a restarted container carries no skills at all. On a volume
  // the restart is what brings back a file the model's own Bash deleted.
  it("forgets everything of a restarted or replaced container, on a tmpfs and on a volume", () => {
    const memo = createSandboxWriteMemo();
    memo.rememberSkillFile(RUN, RUN, SKILL_PATH, CONTENT);
    memo.rememberSkillFile(VOLUME, RUN, SKILL_PATH, CONTENT);
    const restarted = "container-1 2026-09-10T11:30:00Z";
    const replaced = "container-2 2026-09-10T10:00:00Z";

    expect(memo.hasSkillFile(restarted, restarted, SKILL_PATH, CONTENT)).toBe(false);
    expect(memo.hasSkillFile(replaced, replaced, SKILL_PATH, CONTENT)).toBe(false);
    expect(memo.hasSkillFile(VOLUME, restarted, SKILL_PATH, CONTENT)).toBe(false);
    expect(memo.hasSkillFile(VOLUME, RUN, SKILL_PATH, CONTENT)).toBe(true);
  });

  it("misses on changed bytes, an unknown storage or run and a workspace path", () => {
    const memo = createSandboxWriteMemo();
    memo.rememberSkillFile(RUN, RUN, SKILL_PATH, CONTENT);
    memo.rememberSkillFile(RUN, RUN, "/workspace/group/report.md", CONTENT);

    expect(memo.hasSkillFile(RUN, RUN, SKILL_PATH, new TextEncoder().encode("other"))).toBe(false);
    expect(memo.hasSkillFile(null, RUN, SKILL_PATH, CONTENT)).toBe(false);
    expect(memo.hasSkillFile(RUN, null, SKILL_PATH, CONTENT)).toBe(false);
    expect(memo.hasSkillFile(RUN, RUN, "/workspace/group/report.md", CONTENT)).toBe(false);
  });

  it("counts a file as written only while the bytes last written to the storage are these", () => {
    // Two containers of one workspace: the first wrote v1, the second v2, and the skill is rolled
    // back to v1. The first must write again: what it wrote is no longer what lies there.
    const memo = createSandboxWriteMemo();
    const other = "container-2 2026-09-10T10:00:00Z";
    const v2 = new TextEncoder().encode("version 2");
    memo.rememberSkillFile(VOLUME, RUN, SKILL_PATH, CONTENT);
    memo.rememberSkillFile(VOLUME, other, SKILL_PATH, v2);

    expect(memo.hasSkillFile(VOLUME, RUN, SKILL_PATH, CONTENT)).toBe(false);
    expect(memo.hasSkillFile(VOLUME, other, SKILL_PATH, v2)).toBe(true);

    // The same bytes written by both: each has seen them, neither writes again.
    memo.rememberSkillFile(VOLUME, RUN, SKILL_PATH, v2);
    expect(memo.hasSkillFile(VOLUME, RUN, SKILL_PATH, v2)).toBe(true);
    expect(memo.hasSkillFile(VOLUME, other, SKILL_PATH, v2)).toBe(true);
  });

  it("keeps only the latest container runs of a file, so restarts do not grow it for ever", () => {
    // Every idle stop and resume is a new run writing the same bytes to the volume.
    const memo = createSandboxWriteMemo();
    const run = (number: number) =>
      `container-1 2026-09-10T10:00:${String(number).padStart(2, "0")}Z`;
    for (let number = 0; number < 40; number += 1) {
      memo.rememberSkillFile(VOLUME, run(number), SKILL_PATH, CONTENT);
    }

    expect(memo.hasSkillFile(VOLUME, run(39), SKILL_PATH, CONTENT)).toBe(true);
    expect(memo.hasSkillFile(VOLUME, run(32), SKILL_PATH, CONTENT)).toBe(true);
    // A run long gone is no longer kept; were it still alive, it would only write once more.
    expect(memo.hasSkillFile(VOLUME, run(0), SKILL_PATH, CONTENT)).toBe(false);
    expect(memo.hasSkillFile(VOLUME, run(31), SKILL_PATH, CONTENT)).toBe(false);
  });

  it("drops the mark of a file that a container without a known run rewrote", () => {
    const memo = createSandboxWriteMemo();
    memo.rememberSkillFile(VOLUME, RUN, SKILL_PATH, CONTENT);

    memo.rememberSkillFile(VOLUME, null, SKILL_PATH, new TextEncoder().encode("version 2"));

    expect(memo.hasSkillFile(VOLUME, RUN, SKILL_PATH, CONTENT)).toBe(false);
  });

  it("forgets a removed path for every container on that storage, and for no other storage", () => {
    const memo = createSandboxWriteMemo();
    const other = "container-2 2026-09-10T10:00:00Z";
    const reference = "/tmp/home/.agents/skills/auto-analyst/references/method.md";
    const neighbour = "/tmp/home/.agents/skills/auto-analyst-2/SKILL.md";
    // Two containers of one workspace share the volume; a group's tmpfs is its own storage.
    for (const run of [RUN, other]) {
      for (const path of [SKILL_PATH, reference, neighbour]) {
        memo.rememberSkillFile(VOLUME, run, path, CONTENT);
      }
    }
    memo.rememberSkillFile(other, other, SKILL_PATH, CONTENT);

    memo.forgetPath(VOLUME, "/tmp/home/.agents/skills/auto-analyst");

    for (const run of [RUN, other]) {
      expect(memo.hasSkillFile(VOLUME, run, SKILL_PATH, CONTENT)).toBe(false);
      expect(memo.hasSkillFile(VOLUME, run, reference, CONTENT)).toBe(false);
      expect(memo.hasSkillFile(VOLUME, run, neighbour, CONTENT)).toBe(true);
    }
    // Another group's tmpfs holds the same path and its own copy: it is not written again.
    expect(memo.hasSkillFile(other, other, SKILL_PATH, CONTENT)).toBe(true);

    memo.forgetPath(VOLUME, neighbour);
    expect(memo.hasSkillFile(VOLUME, RUN, neighbour, CONTENT)).toBe(false);
    memo.forgetPath(null, SKILL_PATH);
    expect(memo.hasSkillFile(other, other, SKILL_PATH, CONTENT)).toBe(true);
  });
});

describe("skillStorage", () => {
  const generation = "container-1 2026-09-10T10:00:00Z";
  const mounts = [
    {
      Source: "tools",
      Target: "/tools/personal",
      Type: "volume",
      VolumeOptions: { Subpath: "w1" },
    },
    {
      Source: "work",
      Target: "/workspace/personal",
      Type: "volume",
      VolumeOptions: { Subpath: "w1" },
    },
  ];

  it("names the volume behind a trusted HOME, the same for every container that mounts it", () => {
    const path = "/tools/personal/home/.agents/skills/a/SKILL.md";
    const first = skillStorage(mounts, generation, path);

    expect(first).not.toBeNull();
    expect(skillStorage(mounts, "container-2 2026-09-10T11:00:00Z", path)).toBe(first);
    // Another person's volume part behind the same path inside their container.
    const theirs = [{ ...mounts[0], VolumeOptions: { Subpath: "w2" } }];
    expect(skillStorage(theirs, generation, path)).not.toBe(first);
  });

  it("names the container run for a path on no volume, and nothing without a run", () => {
    const path = "/tmp/home/.agents/skills/a/SKILL.md";

    expect(skillStorage(mounts, generation, path)).toBe(generation);
    expect(skillStorage(mounts, null, path)).toBeNull();
    // A mount whose target only starts the same way is not the path's.
    expect(
      skillStorage(mounts, generation, "/tools/personal-2/home/.agents/skills/a/SKILL.md"),
    ).toBe(generation);
  });
});
