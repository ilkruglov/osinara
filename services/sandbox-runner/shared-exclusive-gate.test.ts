/**
 * Shared-exclusive gate tests.
 *
 * Constructs covered:
 * - Shared work runs together; exclusive work waits for it and runs alone; work that arrives
 *   behind a waiting exclusive one waits its turn; a failure frees the gate.
 */
import { describe, expect, it } from "vitest";

import {
  createKeyedSharedExclusiveGate,
  createSharedExclusiveGate,
} from "./shared-exclusive-gate.js";

function held(order: string[], name: string) {
  let release = (): void => undefined;
  const work = async () => {
    order.push(`${name} in`);
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    order.push(`${name} out`);
  };
  return { release: () => release(), work };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("createSharedExclusiveGate", () => {
  it("runs shared work together and exclusive work alone, in the order of arrival", async () => {
    const gate = createSharedExclusiveGate();
    const order: string[] = [];
    const [a, b, removal, c] = ["a", "b", "removal", "c"].map((name) => held(order, name));

    const running = [gate.shared(a!.work), gate.shared(b!.work)];
    running.push(gate.exclusive(removal!.work), gate.shared(c!.work));
    await tick();
    expect(order).toEqual(["a in", "b in"]);

    a!.release();
    await tick();
    expect(order).toEqual(["a in", "b in", "a out"]);
    b!.release();
    await tick();
    expect(order).toEqual(["a in", "b in", "a out", "b out", "removal in"]);
    removal!.release();
    await tick();
    c!.release();
    await Promise.all(running);

    expect(order.slice(5)).toEqual(["removal out", "c in", "c out"]);
  });

  it("keeps the work of one key apart from another key's", async () => {
    // A removal that hangs in one chat's storage must not hold the skill files of another chat.
    const gates = createKeyedSharedExclusiveGate();
    const order: string[] = [];
    const stuck = held(order, "stuck removal");

    const removing = gates.exclusive("storage a", stuck.work);
    await tick();
    await expect(gates.shared("storage b", async () => "written")).resolves.toBe("written");
    let waited = false;
    const sameStorage = gates.shared("storage a", async () => {
      waited = true;
    });
    await tick();
    expect(waited).toBe(false);

    stuck.release();
    await Promise.all([removing, sameStorage]);
    expect(waited).toBe(true);
  });

  it("is free again after work that failed", async () => {
    const gate = createSharedExclusiveGate();

    await expect(
      gate.exclusive(async () => {
        throw new Error("failed");
      }),
    ).rejects.toThrow("failed");
    await expect(gate.shared(async () => "next")).resolves.toBe("next");
  });
});
