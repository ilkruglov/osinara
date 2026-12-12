/**
 * Stopping the sandbox runner.
 *
 * Exports:
 * - `stopSandboxRunner`: the order in which a stopping runner closes its door and removes containers.
 * - `stopOnce`: one stop for every signal that asks for it.
 *
 * Key constructs:
 * - Containers used to be listed and removed while the server still took requests, and one
 *   accepted after the list was read could start a container that nothing removed until the
 *   runner's next start (code review of 11 December 2026).
 * - Closing the server is not enough (review of that fix): a connection busy at that moment keeps
 *   serving requests, and a handler whose client went away is tied to no connection at all. So
 *   the server refuses every new request itself, the stop waits for each handler that had
 *   started, and only then removes containers for the last time.
 * - The wait has no limit of its own: a container being created when a limit ran out would
 *   outlive the last removal. Docker kills the runner 30 seconds after the stop signal; what is
 *   left then is removed by the runner's next start, as before.
 * - A failed first removal does not end the stop: the rest still runs, and the failure is
 *   reported after it.
 */
import type { SandboxEngine } from "./sandbox-engine.js";

/** The part of the runner's server the stop needs. */
interface StoppingServer {
  close(done: (error?: Error) => void): unknown;
  closeAllConnections(): void;
  stopAccepting(): Promise<void>;
}

export async function stopSandboxRunner(input: {
  engine: Pick<SandboxEngine, "stopAllSessions">;
  server: StoppingServer;
}): Promise<void> {
  const ended = input.server.stopAccepting();
  const closed = new Promise<void>((resolve, reject) =>
    input.server.close((error) => (error ? reject(error) : resolve())),
  );
  // A failed close must not surface as an unhandled rejection while the containers are removed.
  closed.catch(() => undefined);
  // Under the operations that had started: they fail on their removed containers and end.
  let firstRemoval: { error: unknown } | undefined;
  try {
    await input.engine.stopAllSessions();
  } catch (error) {
    firstRemoval = { error };
  }
  await ended;
  // Connections that finished requests left open: nothing is served on them any more.
  input.server.closeAllConnections();
  await closed;
  await input.engine.stopAllSessions();
  if (firstRemoval) throw firstRemoval.error;
}

/**
 * The same stop for every caller: a second signal used to find the stop "already running", get a
 * finished promise and exit the process in the middle of it.
 */
export function stopOnce(stop: () => Promise<void>): () => Promise<void> {
  let stopping: Promise<void> | undefined;
  return () => (stopping ??= stop());
}
