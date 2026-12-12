/**
 * Docker sandbox filesystem bridge tests.
 *
 * Constructs covered:
 * - Reads come through the stdout of a process in the container and writes go in on its stdin,
 *   renamed into place there: Docker's archive API is never used (it reaches neither the
 *   read-only root nor a tmpfs HOME) and nothing is staged where the model could swap it.
 * - A missing file reads as null; a directory destination fails with the commit code; a file
 *   above the workspace limit is refused before any process starts; a stream that closes without
 *   ending does not hang the transfer.
 * - A skill package identical to the one already in this container run costs no Docker work.
 * - A restarted container and every workspace file are written again regardless, and so is a
 *   skill package the framework removed in between.
 */
import { Duplex } from "node:stream";

import type Docker from "dockerode";
import { describe, expect, it, vi } from "vitest";

import { createDockerSandboxEngine } from "./docker-sandbox-engine.js";
import { sandboxContainerName } from "./docker-sandbox-lifecycle.js";

const SANDBOX_SESSION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const runtime = {
  egressNetwork: "osinara_sandbox-egress",
  image: "osinara-sandbox-runtime:local",
  project: "osinara",
  toolsVolume: "osinara_tool-environments",
  workspaceVolume: "osinara_workspace-data",
};

interface ExecCall {
  cmd: string[];
  stdin: Buffer;
}
type Reply = { exitCode: number; stdout?: Buffer };

/** A running container whose processes answer `reply(cmd)` and record their stdin. */
function containerAnswering(
  reply: (cmd: string[]) => Reply,
  startedAt = "2026-09-10T10:00:00Z",
  identity: { id: string; mounts: object[] } = {
    id: "container-1",
    mounts: [{ Target: "/tools/personal" }],
  },
) {
  const calls: ExecCall[] = [];
  const container = {
    exec: vi.fn(async (options: { Cmd: string[] }) => {
      const call: ExecCall = { cmd: options.Cmd, stdin: Buffer.alloc(0) };
      calls.push(call);
      const answer = reply(options.Cmd);
      const chunks: Buffer[] = [];
      const stream = new Duplex({
        read() {},
        write(chunk: Buffer, _encoding, done) {
          chunks.push(chunk);
          done();
        },
        final(done) {
          call.stdin = Buffer.concat(chunks);
          done();
        },
      });
      return {
        inspect: vi.fn(async () => ({ ExitCode: answer.exitCode, Running: false })),
        start: vi.fn(async (startOptions: { stdin?: boolean }) => {
          // Without stdin the process answers at once; with it, once the input is closed.
          const respond = () => {
            if (answer.stdout) stream.push(answer.stdout);
            stream.push(null);
          };
          if (startOptions.stdin) stream.once("finish", respond);
          else setImmediate(respond);
          return stream;
        }),
      };
    }),
    getArchive: vi.fn(),
    inspect: vi.fn(async () => ({
      Config: { Labels: {} },
      HostConfig: { Mounts: identity.mounts },
      Id: identity.id,
      State: { Running: true, StartedAt: startedAt },
    })),
    putArchive: vi.fn(),
    top: vi.fn(async () => ({ Processes: [] })),
  };
  return { calls, container };
}

const OTHER_SESSION_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

/** `other`, when given, is the container of `OTHER_SESSION_ID`. */
function engineFor(container: unknown, other?: unknown) {
  const docker = {
    getContainer: vi.fn((name: string) =>
      other !== undefined && name === sandboxContainerName(OTHER_SESSION_ID) ? other : container,
    ),
    listContainers: vi.fn(async () => []),
    modem: {
      demuxStream: vi.fn((stream: Duplex, stdout: NodeJS.WritableStream) =>
        stream.on("data", (chunk) => stdout.write(chunk)),
      ),
    },
  } as unknown as Docker;
  return createDockerSandboxEngine({
    docker,
    roots: { toolsRoot: "/tools", workspaceRoot: "/workspaces" },
    runtime,
  });
}

describe("Docker sandbox filesystem bridge", () => {
  it("reads a file through the stdout of a process in the container", async () => {
    const { calls, container } = containerAnswering(() => ({
      exitCode: 0,
      stdout: Buffer.from("hello"),
    }));
    const engine = engineFor(container);

    await expect(engine.readFile(SANDBOX_SESSION_ID, "/tmp/home/report.md")).resolves.toEqual(
      new Uint8Array(Buffer.from("hello")),
    );
    expect(calls[0]!.cmd.slice(-2)).toEqual(["osinara-read", "/tmp/home/report.md"]);
    expect(container.getArchive).not.toHaveBeenCalled();
  });

  it("reads a missing file as null", async () => {
    const { container } = containerAnswering(() => ({ exitCode: 44 }));
    await expect(
      engineFor(container).readFile(SANDBOX_SESSION_ID, "/workspace/personal/none"),
    ).resolves.toBeNull();
  });

  it("writes a file on the stdin of a process that renames it into place", async () => {
    const { calls, container } = containerAnswering(() => ({ exitCode: 0 }));
    await engineFor(container).writeFile(
      SANDBOX_SESSION_ID,
      "/tmp/home/.agents/skills/a/SKILL.md",
      Buffer.from("skill"),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd.slice(-2)).toEqual([
      "osinara-write",
      "/tmp/home/.agents/skills/a/SKILL.md",
    ]);
    expect(calls[0]!.cmd.join(" ")).toContain("mv -T");
    expect(calls[0]!.stdin.toString()).toBe("skill");
    expect(container.putArchive).not.toHaveBeenCalled();
  });

  it("fails a write onto a directory with the commit code", async () => {
    const { container } = containerAnswering(() => ({ exitCode: 1 }));
    await expect(
      engineFor(container).writeFile(
        SANDBOX_SESSION_ID,
        "/workspace/personal/dir",
        Buffer.from("x"),
      ),
    ).rejects.toThrow("AGENT_SANDBOX_RUNNER_FILE_COMMIT_FAILED");
  });

  it("writes an unchanged skill package once per container run, again after a restart", async () => {
    const { calls, container } = containerAnswering(() => ({ exitCode: 0 }));
    const engine = engineFor(container);
    const path = "/tmp/home/.agents/skills/a/SKILL.md";
    await engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("same"));
    await engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("same"));
    expect(calls).toHaveLength(1);

    // Restricted HOME is a tmpfs, so a restart leaves the container without any skill package.
    container.inspect.mockResolvedValue({
      Config: { Labels: {} },
      HostConfig: { Mounts: [{ Target: "/tools/personal" }] },
      Id: "container-1",
      State: { Running: true, StartedAt: "2026-09-10T11:30:00Z" },
    });
    await engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("same"));
    expect(calls).toHaveLength(2);
  });

  it("writes a skill package again after the framework removed it", async () => {
    // A revoked skill's directory is removed; granted again with the same bytes, it must come back.
    const { calls, container } = containerAnswering(() => ({ exitCode: 0 }));
    const engine = engineFor(container);
    const kept = "/tmp/home/.agents/skills/ab/SKILL.md";
    const removed = "/tmp/home/.agents/skills/a/references/method.md";
    await engine.writeFile(SANDBOX_SESSION_ID, kept, Buffer.from("same"));
    await engine.writeFile(SANDBOX_SESSION_ID, removed, Buffer.from("same"));
    await engine.removePath(SANDBOX_SESSION_ID, {
      force: true,
      path: "/tmp/home/.agents/skills/a",
      recursive: true,
    });
    const before = calls.length;

    await engine.writeFile(SANDBOX_SESSION_ID, removed, Buffer.from("same"));
    expect(calls).toHaveLength(before + 1);
    // A neighbour whose name only starts the same way was not removed and is not written again.
    await engine.writeFile(SANDBOX_SESSION_ID, kept, Buffer.from("same"));
    expect(calls).toHaveLength(before + 1);
  });

  it("writes a skill package again in every container of a workspace after one of them removed it", async () => {
    // A trusted HOME is a part of the tools volume that both containers mount.
    const volume = (id: string) =>
      containerAnswering(() => ({ exitCode: 0 }), "2026-09-10T10:00:00Z", {
        id,
        mounts: [
          {
            Source: "tools",
            Target: "/tools/personal",
            Type: "volume",
            VolumeOptions: { Subpath: "w1" },
          },
        ],
      });
    const first = volume("container-1");
    const second = volume("container-2");
    const engine = engineFor(first.container, second.container);
    const path = "/tools/personal/home/.agents/skills/a/SKILL.md";
    await engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("same"));
    expect(first.calls).toHaveLength(1);

    await engine.removePath(OTHER_SESSION_ID, {
      force: true,
      path: "/tools/personal/home/.agents/skills/a",
      recursive: true,
    });
    await engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("same"));

    expect(first.calls).toHaveLength(2);
  });

  it("follows a skill through a rollback, a restart and a failed write on a shared volume", async () => {
    const mounts = [
      {
        Source: "tools",
        Target: "/tools/personal",
        Type: "volume",
        VolumeOptions: { Subpath: "w1" },
      },
    ];
    let failSecond = false;
    const first = containerAnswering(() => ({ exitCode: 0 }), "2026-09-10T10:00:00Z", {
      id: "container-1",
      mounts,
    });
    const second = containerAnswering(
      () => ({ exitCode: failSecond ? 1 : 0 }),
      "2026-09-10T10:00:00Z",
      { id: "container-2", mounts },
    );
    const engine = engineFor(first.container, second.container);
    const path = "/tools/personal/home/.agents/skills/a/SKILL.md";
    const write = (session: string, bytes: string) =>
      engine.writeFile(session, path, Buffer.from(bytes));

    // Rolled back to the bytes the first container wrote before the second wrote others.
    await write(SANDBOX_SESSION_ID, "v1");
    await write(OTHER_SESSION_ID, "v2");
    await write(SANDBOX_SESSION_ID, "v1");
    expect(first.calls).toHaveLength(2);

    // A write of the second container that failed leaves the file unknown for the first too.
    failSecond = true;
    await expect(write(OTHER_SESSION_ID, "v3")).rejects.toThrow();
    await write(SANDBOX_SESSION_ID, "v1");
    expect(first.calls).toHaveLength(3);

    // A restart writes the package again: it is what brings back a file the model deleted.
    await write(SANDBOX_SESSION_ID, "v1");
    expect(first.calls).toHaveLength(3);
    first.container.inspect.mockResolvedValue({
      Config: { Labels: {} },
      HostConfig: { Mounts: mounts },
      Id: "container-1",
      State: { Running: true, StartedAt: "2026-09-10T11:30:00Z" },
    });
    await write(SANDBOX_SESSION_ID, "v1");
    expect(first.calls).toHaveLength(4);
  });

  it("does not hold one storage's skill writes behind a removal on another", async () => {
    const group = (id: string) =>
      containerAnswering(() => ({ exitCode: 0 }), "2026-09-10T10:00:00Z", { id, mounts: [] });
    const first = group("container-1");
    const second = group("container-2");
    const engine = engineFor(first.container, second.container);
    let finishRemoval = (): void => undefined;
    const answer = second.container.exec.getMockImplementation()!;
    second.container.exec.mockImplementationOnce(async (options: { Cmd: string[] }) => {
      const process = await answer(options);
      const inspect = process.inspect;
      process.inspect = vi.fn(async () => {
        await new Promise<void>((resolve) => {
          finishRemoval = resolve;
        });
        return await inspect();
      });
      return process;
    });

    const removing = engine.removePath(OTHER_SESSION_ID, {
      force: true,
      path: "/tmp/home/.agents/skills/a",
      recursive: true,
    });
    await vi.waitFor(() => expect(second.calls).toHaveLength(1));
    // The other group's removal hangs; this group's skill file is written all the same.
    await engine.writeFile(
      SANDBOX_SESSION_ID,
      "/tmp/home/.agents/skills/a/SKILL.md",
      Buffer.from("x"),
    );
    expect(first.calls).toHaveLength(1);

    finishRemoval();
    await removing;
  });

  it("keeps a group's skill package when another group removes the same path on its own tmpfs", async () => {
    const group = (id: string) =>
      containerAnswering(() => ({ exitCode: 0 }), "2026-09-10T10:00:00Z", { id, mounts: [] });
    const first = group("container-1");
    const second = group("container-2");
    const engine = engineFor(first.container, second.container);
    const path = "/tmp/home/.agents/skills/a/SKILL.md";
    await engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("same"));

    await engine.removePath(OTHER_SESSION_ID, {
      force: true,
      path: "/tmp/home/.agents/skills/a",
      recursive: true,
    });
    await engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("same"));

    // Its own copy is still there: writing it again could even be refused by a full quota.
    expect(first.calls).toHaveLength(1);
  });

  it("writes a skill file again after a write of it that failed", async () => {
    // What a failed write left in place is unknown: the earlier bytes no longer count as there,
    // or a rollback to them would be skipped.
    let failNext = false;
    const { calls, container } = containerAnswering(() => ({ exitCode: failNext ? 1 : 0 }));
    const engine = engineFor(container);
    const path = "/tmp/home/.agents/skills/a/SKILL.md";
    await engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("v1"));
    failNext = true;
    await expect(engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("v2"))).rejects.toThrow();
    failNext = false;
    const before = calls.length;

    await engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("v1"));
    expect(calls).toHaveLength(before + 1);
  });

  it("writes a skill package again after a removal that failed", async () => {
    // What a failed `rm` left is unknown: nothing under the path counts as written.
    const { calls, container } = containerAnswering((cmd) => ({
      exitCode: cmd[0] === "rm" ? 1 : 0,
    }));
    const engine = engineFor(container);
    const path = "/tmp/home/.agents/skills/a/SKILL.md";
    await engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("same"));
    await expect(
      engine.removePath(SANDBOX_SESSION_ID, { force: true, path, recursive: false }),
    ).rejects.toThrow("AGENT_SANDBOX_RUNNER_REMOVE_FAILED");
    const before = calls.length;

    await engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("same"));
    expect(calls).toHaveLength(before + 1);
  });

  it("removes a skill package only after the writes of it under way have ended", async () => {
    // A write that finished in the container while the removal ran used to be marked as written
    // after the removal had forgotten it: the file was gone and never written again.
    const { calls, container } = containerAnswering(() => ({ exitCode: 0 }));
    const engine = engineFor(container);
    const path = "/tmp/home/.agents/skills/a/SKILL.md";
    const answer = container.exec.getMockImplementation()!;
    let finishWrite = (): void => undefined;
    container.exec.mockImplementationOnce(async (options: { Cmd: string[] }) => {
      const process = await answer(options);
      const inspect = process.inspect;
      // The file is already in place; the runner still waits for the process's exit code.
      process.inspect = vi.fn(async () => {
        await new Promise<void>((resolve) => {
          finishWrite = resolve;
        });
        return await inspect();
      });
      return process;
    });

    const writing = engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("same"));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const removing = engine.removePath(SANDBOX_SESSION_ID, {
      force: true,
      path: "/tmp/home/.agents/skills/a",
      recursive: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.map((call) => call.cmd[0])).not.toContain("rm");

    finishWrite();
    await Promise.all([writing, removing]);
    expect(calls.map((call) => call.cmd[0]).at(-1)).toBe("rm");
    await engine.writeFile(SANDBOX_SESSION_ID, path, Buffer.from("same"));
    expect(calls).toHaveLength(3);
  });

  it("refuses a file above the workspace limit before starting a process", async () => {
    const { calls, container } = containerAnswering(() => ({ exitCode: 0 }));
    await expect(
      engineFor(container).writeFile(
        SANDBOX_SESSION_ID,
        "/workspace/personal/big.bin",
        Buffer.alloc(50 * 1024 * 1024 + 1),
      ),
    ).rejects.toThrow("AGENT_SANDBOX_RUNNER_FILE_TOO_LARGE");
    expect(calls).toHaveLength(0);
  });

  it("finishes a read whose stream closes without ending", async () => {
    const { container } = containerAnswering(() => ({ exitCode: 0 }));
    container.exec.mockImplementationOnce(async () => {
      const stream = new Duplex({
        read() {},
        write(_chunk, _encoding, done) {
          done();
        },
      });
      return {
        inspect: vi.fn(async () => ({ ExitCode: 0, Running: false })),
        start: vi.fn(async () => {
          setImmediate(() => stream.destroy());
          return stream;
        }),
      };
    });
    await expect(
      engineFor(container).readFile(SANDBOX_SESSION_ID, "/workspace/personal/a.txt"),
    ).resolves.toEqual(new Uint8Array());
  });

  it("writes an identical workspace file again, because nothing else restores it", async () => {
    const { calls, container } = containerAnswering(() => ({ exitCode: 0 }));
    const engine = engineFor(container);
    await engine.writeFile(
      SANDBOX_SESSION_ID,
      "/workspace/personal/report.md",
      Buffer.from("same"),
    );
    await engine.writeFile(
      SANDBOX_SESSION_ID,
      "/workspace/personal/report.md",
      Buffer.from("same"),
    );
    expect(calls).toHaveLength(2);
  });
});
