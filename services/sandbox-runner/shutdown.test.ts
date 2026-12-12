/**
 * Sandbox runner shutdown tests, over a real HTTP server.
 *
 * Constructs covered:
 * - `stopSandboxRunner`: a connection busy when the stop began serves nothing after it, and an
 *   open one answers 503 while the stop waits; an operation whose client went away is still
 *   awaited, so the last removal of containers comes after everything that could start one; a
 *   failed first removal does not cut the stop short; a failed close fails the stop.
 * - `stopOnce`: a second signal waits for the stop under way.
 */
import { Agent, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { SandboxEngine } from "./sandbox-engine.js";
import { createSandboxRunnerServer } from "./server.js";
import { stopOnce, stopSandboxRunner } from "./shutdown.js";

const agents: Agent[] = [];
afterEach(() => {
  for (const agent of agents.splice(0)) agent.destroy();
});

function deferred() {
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
}

function engine(order: string[]): SandboxEngine {
  return {
    createSession: vi.fn(async () => ({ created: true, seedRequired: false, sessionId: "s" })),
    deleteToolEnvironment: vi.fn(async () => undefined),
    health: vi.fn(async () => undefined),
    readFile: vi.fn(async () => null),
    reconcileIdleSessions: vi.fn(async () => ({ removed: 0, stopped: 0 })),
    removePath: vi.fn(async () => undefined),
    runGoogleWorkspace: vi.fn(async () => ({
      exitCode: 0,
      processId: "p",
      stderr: "",
      stdout: "",
    })),
    runProcess: vi.fn(async () => ({ exitCode: 0, processId: "p", stderr: "", stdout: "" })),
    stopAllSessions: vi.fn(async () => void order.push("sweep")),
    stopSession: vi.fn(async () => undefined),
    writeFile: vi.fn(async () => undefined),
  };
}

async function listening(sandbox: SandboxEngine) {
  const server = createSandboxRunnerServer({ engine: sandbox });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a TCP server's address is AddressInfo
  const { port } = server.address() as AddressInfo;
  /** A client with one kept-alive connection of its own. */
  const client = () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    agents.push(agent);
    /** One GET on that connection: the status, or `closed` when it was refused. */
    return () =>
      new Promise<number | "closed">((resolve) => {
        const sent = httpRequest(
          { agent, host: "127.0.0.1", path: "/health", port },
          (response) => {
            response.resume();
            response.once("end", () => resolve(response.statusCode ?? 0));
          },
        );
        sent.once("error", () => resolve("closed"));
        sent.end();
      });
  };
  return { client, health: client(), port, server };
}

describe("stopSandboxRunner", () => {
  it("serves nothing more on a connection that was busy when the stop began", async () => {
    const order: string[] = [];
    const sandbox = engine(order);
    const first = deferred();
    vi.mocked(sandbox.health).mockImplementationOnce(() => first.held);
    const { health, server } = await listening(sandbox);

    const busy = health();
    await vi.waitFor(() => expect(sandbox.health).toHaveBeenCalledTimes(1));
    const stopped = stopSandboxRunner({ engine: sandbox, server });
    await vi.waitFor(() => expect(order).toEqual(["sweep"]));
    first.release();
    await expect(busy).resolves.toBe(200);

    // The same connection again: before, the runner answered 200 and could start a container.
    await expect(health()).resolves.not.toBe(200);
    await stopped;
    expect(sandbox.health).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["sweep", "sweep"]);
  });

  it("answers 503 on a connection freed while an operation started before the stop still runs", async () => {
    const order: string[] = [];
    const sandbox = engine(order);
    const short = deferred();
    const long = deferred();
    vi.mocked(sandbox.health)
      .mockImplementationOnce(() => short.held)
      .mockImplementationOnce(() => long.held);
    const { client, health, server } = await listening(sandbox);
    const freed = client();
    const first = freed();
    await vi.waitFor(() => expect(sandbox.health).toHaveBeenCalledTimes(1));
    const busy = health();
    await vi.waitFor(() => expect(sandbox.health).toHaveBeenCalledTimes(2));

    const stopped = stopSandboxRunner({ engine: sandbox, server });
    await vi.waitFor(() => expect(order).toEqual(["sweep"]));
    short.release();
    await expect(first).resolves.toBe(200);
    // That connection is open and free, and the stop still waits for the long operation: without
    // the refusal the runner served this request and could start a container between the sweeps.
    await expect(freed()).resolves.toBe(503);
    expect(sandbox.health).toHaveBeenCalledTimes(2);

    long.release();
    await expect(busy).resolves.toBe(200);
    await stopped;
    expect(order).toEqual(["sweep", "sweep"]);
  });

  it("goes on to the end after the first removal of containers failed, then reports it", async () => {
    const order: string[] = [];
    const sandbox = engine(order);
    vi.mocked(sandbox.stopAllSessions).mockImplementationOnce(async () => {
      order.push("sweep failed");
      throw new Error("docker 500");
    });
    const { server } = await listening(sandbox);

    await expect(stopSandboxRunner({ engine: sandbox, server })).rejects.toThrow("docker 500");

    expect(order).toEqual(["sweep failed", "sweep"]);
    expect(server.listening).toBe(false);
  });

  it("removes containers last, after an operation whose client went away has ended", async () => {
    const order: string[] = [];
    const sandbox = engine(order);
    const creation = deferred();
    vi.mocked(sandbox.createSession).mockImplementationOnce(async () => {
      await creation.held;
      order.push("created");
      return { created: true, seedRequired: false, sessionId: "s" };
    });
    const { port, server } = await listening(sandbox);
    const sent = httpRequest({
      headers: { "content-type": "application/json" },
      host: "127.0.0.1",
      method: "POST",
      path: "/v1/sessions",
      port,
    });
    sent.once("error", () => undefined);
    sent.end(
      JSON.stringify({
        access: "trusted",
        eveSessionId: "wrun_01JZ8K4R0W6G73VTHX9NF2QABC",
        mounts: [{ mountPoint: "personal", workspaceId: "11111111-1111-4111-8111-111111111111" }],
        sandboxSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        seedDigest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      }),
    );
    await vi.waitFor(() => expect(sandbox.createSession).toHaveBeenCalledTimes(1));
    sent.destroy();

    const stopped = stopSandboxRunner({ engine: sandbox, server });
    await vi.waitFor(() => expect(order).toEqual(["sweep"]));
    // The client is gone and the server has nothing open, yet the container is still being made.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(order).toEqual(["sweep"]);
    creation.release();
    await stopped;

    expect(order).toEqual(["sweep", "created", "sweep"]);
  });

  it("waits for a started operation however long it takes", async () => {
    // A limit of 15 seconds on this wait let a container being created at that moment outlive
    // the last removal.
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      let operationsEnded = (): void => undefined;
      let closed = (): void => undefined;
      const server = {
        close: (done: (error?: Error) => void) => {
          closed = done;
        },
        closeAllConnections: () => {
          order.push("connections closed");
          closed();
        },
        stopAccepting: () =>
          new Promise<void>((resolve) => {
            operationsEnded = resolve;
          }),
      };
      const stopped = stopSandboxRunner({
        engine: { stopAllSessions: vi.fn(async () => void order.push("sweep")) },
        server,
      });

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(order).toEqual(["sweep"]);
      operationsEnded();
      await stopped;

      expect(order).toEqual(["sweep", "connections closed", "sweep"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives every signal the one stop that is under way", async () => {
    let finish = (): void => undefined;
    const stop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const once = stopOnce(stop);

    const first = once();
    const second = once();
    let secondEnded = false;
    void second.then(() => {
      secondEnded = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    // The second signal used to get a finished promise and exit the process mid-stop.
    expect(secondEnded).toBe(false);
    finish();
    await Promise.all([first, second]);

    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("fails when the server could not close", async () => {
    const order: string[] = [];
    const sandbox = engine(order);
    // Never listening: `close` reports it.
    const server = createSandboxRunnerServer({ engine: sandbox });

    await expect(stopSandboxRunner({ engine: sandbox, server })).rejects.toThrow();
  });
});
