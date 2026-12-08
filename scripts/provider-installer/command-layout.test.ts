/**
 * The `osinara` command's layout (plan 2026-12-06-installer-and-commands).
 *
 * Constructs covered:
 * - `relocateCommand`: the verified binary moves under `/opt/osinara/bin` (the only tree the deploy
 *   controller may write) and its old path becomes a link to it; the bytes are kept exactly.
 * - `commandUpdatesItself`: true only for that link; a plain file (an install before this change)
 *   or a link elsewhere is not updated by the controller.
 */
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { commandUpdatesItself, relocateCommand } from "./command-layout.js";

// Every handle `open` gives while this is set fails its write as a full disk does.
const fullDisk = vi.hoisted(() => ({ on: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (fullDisk.on) {
        handle.writeFile = async () => {
          throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        };
      }
      return handle;
    },
  };
});

const roots: string[] = [];

async function layout() {
  const root = await mkdtemp(join(tmpdir(), "osinara-command-layout-"));
  roots.push(root);
  await mkdir(join(root, "usr-local-bin"));
  await mkdir(join(root, "opt-bin"));
  const paths = {
    link: join(root, "usr-local-bin", "osinara"),
    target: join(root, "opt-bin", "osinara"),
  };
  await writeFile(paths.link, Buffer.from("verified binary bytes"), { mode: 0o755 });
  return paths;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("command layout", () => {
  it("moves the binary under the managed tree and links the old path to it", async () => {
    const paths = await layout();

    await relocateCommand(paths);

    expect(await readFile(paths.target)).toEqual(Buffer.from("verified binary bytes"));
    expect((await lstat(paths.target)).mode & 0o777).toBe(0o755);
    expect((await lstat(paths.link)).isSymbolicLink()).toBe(true);
    expect(await readlink(paths.link)).toBe(paths.target);
    await expect(commandUpdatesItself(paths)).resolves.toBe(true);
  });

  it("does not count a plain file or a link elsewhere as a command that updates itself", async () => {
    const paths = await layout();
    await expect(commandUpdatesItself(paths)).resolves.toBe(false);

    await rm(paths.link);
    await symlink("/somewhere/else", paths.link);
    await expect(commandUpdatesItself(paths)).resolves.toBe(false);
  });

  it("refuses to move a command that is already a link", async () => {
    const paths = await layout();
    await rm(paths.link);
    await symlink(paths.target, paths.link);

    await expect(relocateCommand(paths)).rejects.toMatchObject({
      code: "OSINARA_INSTALL_COMMAND_RELOCATION_FAILED",
    });
  });

  it("leaves no partial copy behind when the binary cannot be placed", async () => {
    const paths = await layout();
    await mkdir(paths.target);

    await expect(relocateCommand(paths)).rejects.toMatchObject({
      code: "OSINARA_INSTALL_COMMAND_RELOCATION_FAILED",
    });
    const left = await readdir(join(paths.target, ".."));
    expect(left.filter((name) => name.startsWith(".osinara."))).toEqual([]);
    expect((await lstat(paths.link)).isFile()).toBe(true);
  });

  it("removes the partial copy when writing it fails, as on a full disk", async () => {
    const paths = await layout();
    fullDisk.on = true;
    try {
      await expect(relocateCommand(paths)).rejects.toMatchObject({
        cause: { code: "ENOSPC" },
        code: "OSINARA_INSTALL_COMMAND_RELOCATION_FAILED",
      });
    } finally {
      fullDisk.on = false;
    }

    const left = await readdir(join(paths.target, ".."));
    expect(left.filter((name) => name.startsWith(".osinara."))).toEqual([]);
  });
});
