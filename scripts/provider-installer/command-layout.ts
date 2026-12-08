/**
 * Where the `osinara` command lives, so that updates can replace it.
 *
 * Exports:
 * - `COMMAND_LAYOUT`: the command's public path and its managed binary under `/opt/osinara/bin`.
 * - `relocateCommand`: moves the verified binary under the managed tree and links the public path.
 * - `commandUpdatesItself`: whether the public path is exactly that link.
 *
 * Key constructs:
 * - The deploy controller runs with `ProtectSystem=strict` and may write only `/opt/osinara`
 *   (`infra/systemd/osinara-deploy.service`); it cannot replace `/usr/local/bin/osinara`. The binary
 *   moves under `/opt/osinara/bin` as the last step of a successful install: until then
 *   `install.sh`'s copy stays the working command, also after a failed install (`bootstrap.sh`).
 * - Both replacements are a write to a temporary name in the same directory and a rename, so the
 *   command is never missing or half written.
 * - An install from before this change keeps a plain file and is never touched by the controller.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, readlink, rename, rm, symlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { InstallerError } from "./errors.ts";

export interface CommandLayout {
  /** The path people type, `/usr/local/bin/osinara`. */
  readonly link: string;
  /** The binary the controller replaces, `/opt/osinara/bin/osinara`. */
  readonly target: string;
}

export const COMMAND_LAYOUT: CommandLayout = Object.freeze({
  link: "/usr/local/bin/osinara",
  target: "/opt/osinara/bin/osinara",
});

function temporaryPath(path: string): string {
  return join(dirname(path), `.${basename(path)}.${randomBytes(8).toString("hex")}`);
}

async function writeExecutable(path: string, bytes: Buffer): Promise<void> {
  const staged = temporaryPath(path);
  const handle = await open(
    staged,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o755,
  );
  try {
    try {
      await handle.writeFile(bytes);
      await handle.chmod(0o755);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(staged, path);
  } catch (error) {
    // A partial copy (a full disk, a failed sync) would only take space on that same full disk.
    await rm(staged, { force: true });
    throw error;
  }
}

async function replaceWithLink(link: string, target: string): Promise<void> {
  const staged = temporaryPath(link);
  await symlink(target, staged);
  try {
    await rename(staged, link);
  } catch (error) {
    await rm(staged, { force: true });
    throw error;
  }
}

export async function relocateCommand(layout: CommandLayout = COMMAND_LAYOUT): Promise<void> {
  try {
    const current = await lstat(layout.link);
    if (!current.isFile()) throw new Error("the command is not a plain file");
    await writeExecutable(layout.target, await readFile(layout.link));
    await replaceWithLink(layout.link, layout.target);
  } catch (error) {
    throw new InstallerError(
      "OSINARA_INSTALL_COMMAND_RELOCATION_FAILED",
      `Команда осталась в ${layout.link} и не будет обновляться вместе с Мией`,
      { cause: error },
    );
  }
}

export async function commandUpdatesItself(
  layout: CommandLayout = COMMAND_LAYOUT,
): Promise<boolean> {
  try {
    const current = await lstat(layout.link);
    return current.isSymbolicLink() && (await readlink(layout.link)) === layout.target;
  } catch {
    return false;
  }
}
