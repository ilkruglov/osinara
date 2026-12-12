/**
 * Memory of the skill package files the runner already wrote, by where they physically live.
 *
 * Exports:
 * - `isSkillPackagePath`: the derived, framework-owned files this memo is allowed to skip.
 * - `skillStorage`: the storage behind a path - a volume, or the container run itself.
 * - `createSandboxWriteMemo`: skill-file state bound to one storage.
 *
 * Key construct:
 * - Eve rewrites every dynamic skill package on every turn (`dispatchDynamicSkillEvent` has no
 *   diff), which cost 2–5 seconds per Telegram turn in external groups: eleven files, three Docker
 *   operations each. The content of a package rarely changes, so the second write of identical
 *   bytes is skipped.
 * - A file counts as written for a container run (id plus start time) that wrote the bytes now
 *   lying on the storage. A restricted `$HOME` is a tmpfs: a restarted container has no skills,
 *   and remembering by session alone would leave `load_skill` failing until the session rotated.
 *   On a volume a restart is what writes back a file the model's own Bash deleted, and other
 *   bytes written by another container of the workspace end the mark of every run (a skill
 *   rolled back to the earlier version is written again).
 * - A file is forgotten for its whole storage. A trusted `$HOME` is a part of the tools volume
 *   that every container of one workspace mounts: what one of them removed is gone for all of
 *   them, and for no other workspace or group, although the path inside the container is the
 *   same (review of 12 December 2026: forgetting went by the container run, then by the path
 *   alone). No storage or no run disables the memo.
 * - Only skill packages qualify. Workspace files are user data: an identical rewrite there must
 *   still reach the container, because nothing else restores a file the model deleted.
 * - A path the framework removes is forgotten with everything under it: Eve removes the package
 *   of a skill that left the turn, and the same bytes granted again were skipped as already
 *   written, so the skill was listed and `load_skill` found no `SKILL.md` (review 11 December 2026).
 */
import { createHash } from "node:crypto";

const SKILL_PACKAGE_PATH_PATTERN = /(?:^|\/)\.agents\/skills\/|^\/workspace\/skills\//u;
const MAX_REMEMBERED_FILES = 512;
/** Container runs kept per file: far more than the containers that share one storage at a time. */
const MAX_REMEMBERED_RUNS = 8;

export interface SandboxWriteMemo {
  /** True when this container run already wrote this exact content to this storage. */
  readonly hasSkillFile: (
    storage: string | null,
    run: string | null,
    path: string,
    content: Uint8Array,
  ) => boolean;
  readonly rememberSkillFile: (
    storage: string | null,
    run: string | null,
    path: string,
    content: Uint8Array,
  ) => void;
  /**
   * Drops a file, or everything under a directory, for every container run on this storage:
   * after a removal, and after a write that failed and left the file unknown.
   */
  readonly forgetPath: (storage: string | null, path: string) => void;
}

/** The part of a container's mount this module reads. */
interface MountLike {
  Source?: string;
  Target?: string;
  Type?: string;
  VolumeOptions?: { Subpath?: string };
}

/**
 * Where the file at `path` physically lives: the volume part mounted over it, the same for every
 * container that mounts it, or else the container run (`generation`), whose tmpfs nobody shares.
 */
export function skillStorage(
  mounts: readonly MountLike[],
  generation: string | null,
  path: string,
): string | null {
  let volume: MountLike | undefined;
  for (const mount of mounts) {
    const target = mount.Target;
    if (mount.Type !== "volume" || !target || !mount.Source) continue;
    if (path !== target && !path.startsWith(`${target}/`)) continue;
    if (volume === undefined || target.length > (volume.Target?.length ?? 0)) volume = mount;
  }
  return volume === undefined
    ? generation
    : `volume ${volume.Source} ${volume.VolumeOptions?.Subpath ?? ""}`;
}

/** Framework-owned skill package files, the only writes the runner may skip. */
export function isSkillPackagePath(path: string): boolean {
  return SKILL_PACKAGE_PATH_PATTERN.test(path);
}

function digest(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export function createSandboxWriteMemo(): SandboxWriteMemo {
  // Per file of a storage: the bytes last written there and the container runs that wrote them.
  const skillFiles = new Map<string, { digest: string; runs: Set<string> }>();

  return {
    hasSkillFile(storage, run, path, content) {
      if (storage === null || run === null || !isSkillPackagePath(path)) return false;
      const written = skillFiles.get(`${storage}\u0000${path}`);
      return written !== undefined && written.digest === digest(content) && written.runs.has(run);
    },
    rememberSkillFile(storage, run, path, content) {
      if (storage === null || !isSkillPackagePath(path)) return;
      const key = `${storage}\u0000${path}`;
      if (run === null) {
        // Written by a container whose run cannot be named: what lay there no longer does.
        skillFiles.delete(key);
        return;
      }
      const bytes = digest(content);
      const written = skillFiles.get(key);
      // Other bytes replace what lay there, for every run: a container that wrote the earlier
      // ones writes again when they are asked for once more (a skill rolled back).
      const runs = written?.digest === bytes ? written.runs : new Set<string>();
      runs.delete(run);
      runs.add(run);
      // Every restart is a new run; only the latest are kept, or the set grew with each of them.
      for (const oldest of runs) {
        if (runs.size <= MAX_REMEMBERED_RUNS) break;
        runs.delete(oldest);
      }
      skillFiles.delete(key);
      skillFiles.set(key, { digest: bytes, runs });
      // Insertion order is the eviction order; a rotated container never grows the map forever.
      for (const stale of skillFiles.keys()) {
        if (skillFiles.size <= MAX_REMEMBERED_FILES) break;
        skillFiles.delete(stale);
      }
    },
    forgetPath(storage, path) {
      if (storage === null) return;
      const file = `${storage}\u0000${path.replace(/\/+$/u, "")}`;
      const directory = `${file}/`;
      for (const key of skillFiles.keys()) {
        if (key === file || key.startsWith(directory)) skillFiles.delete(key);
      }
    },
  };
}
