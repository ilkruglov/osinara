/**
 * A gate that lets shared work run together and exclusive work run alone.
 *
 * Exports:
 * - `createSharedExclusiveGate`: `shared(work)` and `exclusive(work)`, served in order of arrival.
 * - `createKeyedSharedExclusiveGate`: one such gate per key, kept only while it is in use.
 *
 * Key construct:
 * - Skill package files are written in parallel and remembered as written once the write returns;
 *   a removal of the package that ran beside such a write could forget the file before the write
 *   remembered it, leaving a file that is gone marked as written. Writes take the gate shared,
 *   a removal takes it exclusive. Work that arrives behind a waiting removal waits its turn, so a
 *   stream of writes cannot hold a removal back for ever.
 * - One gate for the whole runner made a write or a removal that hung in one chat hold the skill
 *   files of every chat (review of 12 December 2026): the gate is per storage.
 */
export interface SharedExclusiveGate {
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  shared<T>(work: () => Promise<T>): Promise<T>;
}

export function createSharedExclusiveGate(): SharedExclusiveGate {
  let sharedRunning = 0;
  let exclusiveRunning = false;
  const waiting: Array<{ exclusive: boolean; start: () => void }> = [];

  const enter = (exclusive: boolean): void => {
    if (exclusive) exclusiveRunning = true;
    else sharedRunning += 1;
  };
  const blocked = (exclusive: boolean): boolean =>
    exclusiveRunning || (exclusive && sharedRunning > 0);
  const admit = (): void => {
    for (let head = waiting[0]; head !== undefined && !blocked(head.exclusive); head = waiting[0]) {
      waiting.shift();
      head.start();
    }
  };

  async function run<T>(exclusive: boolean, work: () => Promise<T>): Promise<T> {
    if (waiting.length > 0 || blocked(exclusive)) {
      await new Promise<void>((resolve) => {
        waiting.push({
          exclusive,
          start: () => {
            enter(exclusive);
            resolve();
          },
        });
      });
    } else {
      enter(exclusive);
    }
    try {
      return await work();
    } finally {
      if (exclusive) exclusiveRunning = false;
      else sharedRunning -= 1;
      admit();
    }
  }

  return {
    exclusive: (work) => run(true, work),
    shared: (work) => run(false, work),
  };
}

export interface KeyedSharedExclusiveGate {
  exclusive<T>(key: string, work: () => Promise<T>): Promise<T>;
  shared<T>(key: string, work: () => Promise<T>): Promise<T>;
}

export function createKeyedSharedExclusiveGate(): KeyedSharedExclusiveGate {
  const gates = new Map<string, { gate: SharedExclusiveGate; users: number }>();

  async function run<T>(key: string, enter: (gate: SharedExclusiveGate) => Promise<T>): Promise<T> {
    const entry = gates.get(key) ?? { gate: createSharedExclusiveGate(), users: 0 };
    gates.set(key, entry);
    entry.users += 1;
    try {
      return await enter(entry.gate);
    } finally {
      entry.users -= 1;
      if (entry.users === 0) gates.delete(key);
    }
  }

  return {
    exclusive: (key, work) => run(key, (gate) => gate.exclusive(work)),
    shared: (key, work) => run(key, (gate) => gate.shared(work)),
  };
}
