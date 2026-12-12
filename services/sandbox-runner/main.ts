/**
 * Isolated sandbox runner process entrypoint.
 *
 * Constructs:
 * - Connects exclusively to the mounted Docker socket.
 * - Discovers Compose-owned volumes/network and starts the private runner API.
 */
import Docker from "dockerode";

import { createDockerSandboxEngine, resolveSandboxDockerRuntime } from "./docker-sandbox-engine.js";
import { SANDBOX_IDLE_SWEEP_INTERVAL_MS } from "./docker-sandbox-lifecycle.js";
import { applyEgressFirewall, killStrayProcesses } from "./docker-sandbox-hardening.js";
import { createHostDiskProbe, createSandboxDiskQuota } from "./sandbox-disk-quota.js";
import { createSandboxRunnerServer } from "./server.js";
import { stopOnce, stopSandboxRunner } from "./shutdown.js";

const RUNNER_PORT = 8080;
const DOCKER_SOCKET_PATH = "/var/run/docker.sock";

const docker = new Docker({ socketPath: DOCKER_SOCKET_PATH });
const resources = await resolveSandboxDockerRuntime(docker);
const engine = createDockerSandboxEngine({
  diskQuota: createSandboxDiskQuota({
    now: Date.now,
    probe: createHostDiskProbe(resources.roots.workspaceRoot),
  }),
  docker,
  hardening: {
    async afterCommand(container, sessionId) {
      const killed = await killStrayProcesses(container);
      if (killed > 0)
        console.info(
          JSON.stringify({
            code: "AGENT_SANDBOX_RUNNER_STRAY_PROCESSES_KILLED",
            killed,
            sessionId,
          }),
        );
    },
    afterStart: (container) =>
      applyEgressFirewall(docker, resources.runtime.image, container, resources.runtime.project),
  },
  ...resources,
});
await engine.stopAllSessions();
await engine.health();

const server = createSandboxRunnerServer({ engine });
server.listen(RUNNER_PORT, "0.0.0.0", () => {
  console.log("Sandbox runner ready", { port: RUNNER_PORT });
});

// Stop idle compute for reuse, then remove expired/excess entries under an explicit hard bound.
const idleSweep = setInterval(() => {
  void engine.reconcileIdleSessions(new Date()).then(
    ({ removed, stopped }) => {
      if (removed > 0 || stopped > 0) {
        console.log("Reconciled idle sandbox compute", { removed, stopped });
      }
    },
    (error: unknown) => {
      console.error("Sandbox idle reconciliation failed", { error });
    },
  );
}, SANDBOX_IDLE_SWEEP_INTERVAL_MS);
idleSweep.unref();

// Every signal waits for the one stop: a second one must not exit the process in the middle of it.
const shutdown = stopOnce(async () => {
  clearInterval(idleSweep);
  await stopSandboxRunner({ engine, server });
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log("Sandbox runner stopping", { signal });
    void shutdown().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error("Sandbox runner shutdown failed", { error, signal });
        process.exit(1);
      },
    );
  });
}
