/**
 * One image decodes at a time in the process, and none holds the others.
 *
 * Constructs covered:
 * - `modelImage` calls from different chats wait for each other, in the order they came: a PNG at
 *   the pixel limit took about 650 MB to decode, and four at once took 2.1 GB (repeat review,
 *   4 December 2026; the ingress drains up to 20 chats at once). The owner chose one at a time.
 * - A refused image does not stop the next ones.
 * - A slow decode ends by sharp's own 15 s limit, with its own code and message, not "unsupported
 *   format".
 * - A decode sharp's limit does not reach (an EXIF turn decodes before it starts, a decoder that
 *   hangs never checks it) is given up after 20 s, and the next image goes on (repeat reviews).
 * - A call given up does not start its decode later, and while a given-up decode still runs (it
 *   holds a thread of the process pool) new images are refused at once instead of taking more of
 *   the pool, which file reads and DNS share (repeat review, 4 December 2026).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { isAppError } from "../app-error.js";

let active = 0;
let mostAtOnce = 0;
const started: string[] = [];
const encoded: string[] = [];
const limits: number[] = [];
const releaseStuck: (() => void)[] = [];

/**
 * A sharp stand-in: a decode runs from `metadata` to the end of `toBuffer`. The input names its
 * fate: "bad" has no readable header, "slow" ends by sharp's time limit, "late" reads its header
 * after 25 s, "overdue" past the deadline before its timer runs, "stuck" ends when released.
 */
vi.mock("sharp", () => ({
  default: (bytes: Uint8Array) => {
    const name = new TextDecoder().decode(bytes);
    const pipeline = {
      async metadata() {
        started.push(name);
        if (name === "bad") throw new Error("Input buffer contains unsupported image format");
        if (name === "late") await new Promise((resolve) => setTimeout(resolve, 25_000));
        // The header is read just past the deadline, before the deadline's timer gets to run, and
        // the wall clock was set back meanwhile: only the monotonic clock tells.
        if (name === "overdue") {
          vi.advanceTimersByTime(20_001);
          vi.setSystemTime(Date.now() - 60_000);
        }
        active += 1;
        mostAtOnce = Math.max(mostAtOnce, active);
        await Promise.resolve();
        return { format: "jpeg", hasAlpha: false, height: 10, width: 10 };
      },
      jpeg: () => pipeline,
      png: () => pipeline,
      resize: () => pipeline,
      rotate: () => pipeline,
      timeout: (options: { seconds: number }) => {
        limits.push(options.seconds);
        return pipeline;
      },
      async toBuffer() {
        encoded.push(name);
        if (name === "stuck") await new Promise<void>((resolve) => releaseStuck.push(resolve));
        await Promise.resolve();
        active -= 1;
        if (name === "slow") throw new Error("timeout: 5% complete");
        return Buffer.from("encoded");
      },
    };
    return pipeline;
  },
}));

const { modelImage } = await import("./model-image.js");
const bytes = (name: string) => new TextEncoder().encode(name);

afterEach(() => {
  vi.useRealTimers();
});

function settleInto(outcome: Map<string, string>, name: string) {
  void modelImage(bytes(name)).then(
    () => outcome.set(name, "ok"),
    (error: unknown) => outcome.set(name, isAppError(error) ? error.code : "error"),
  );
}

describe("modelImage across chats", () => {
  it("decodes one image at a time, in order, past refused, slow and late ones", async () => {
    vi.useFakeTimers();
    const outcome = new Map<string, string>();
    for (const name of ["a", "bad", "slow", "late", "b"]) settleInto(outcome, name);

    await vi.advanceTimersByTimeAsync(19_999);
    expect(outcome.has("late")).toBe(false);
    expect(mostAtOnce).toBe(1);
    // The deadline gives "late" up; its header comes at 25 s, and "b" is refused meanwhile.
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.get("late")).toBe("AGENT_WORKSPACE_VISION_DECODE_TIMEOUT");
    expect(outcome.get("b")).toBe("AGENT_WORKSPACE_VISION_BUSY");
    await vi.advanceTimersByTimeAsync(5_000);
    // Given up, "late" never starts its decode; the pool is free again for the next image.
    settleInto(outcome, "c");
    await vi.advanceTimersByTimeAsync(0);

    expect(Object.fromEntries(outcome)).toEqual({
      a: "ok",
      b: "AGENT_WORKSPACE_VISION_BUSY",
      bad: "AGENT_WORKSPACE_VISION_TYPE_UNSUPPORTED",
      c: "ok",
      late: "AGENT_WORKSPACE_VISION_DECODE_TIMEOUT",
      slow: "AGENT_WORKSPACE_VISION_DECODE_TIMEOUT",
    });
    expect(started).toEqual(["a", "bad", "slow", "late", "c"]);
    expect(encoded).not.toContain("late");
    expect(new Set(limits)).toEqual(new Set([15]));
    expect(vi.getTimerCount()).toBe(0);
  });

  // Repeat review, 4 December 2026: with the event loop busy the deadline's timer ran late, and a
  // decode started past the deadline.
  it("starts no decode past the deadline even before the deadline's timer runs", async () => {
    // Only the clocks are fake: the real 20 s timer stays far away while the header comes late.
    vi.useFakeTimers({ toFake: ["Date", "performance"] });

    const result = await modelImage(bytes("overdue")).then(
      () => "ok",
      (error: unknown) => (isAppError(error) ? error.code : "error"),
    );

    expect(encoded).not.toContain("overdue");
    expect(result).toBe("AGENT_WORKSPACE_VISION_DECODE_TIMEOUT");
  });

  it("refuses new images at once while a given-up decode still runs", async () => {
    vi.useFakeTimers();
    const outcome = new Map<string, string>();
    settleInto(outcome, "stuck");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(outcome.get("stuck")).toBe("AGENT_WORKSPACE_VISION_DECODE_TIMEOUT");

    settleInto(outcome, "d");
    await vi.advanceTimersByTimeAsync(0);
    // Not this file's fault: its own code, so the tools do not say "take another file".
    expect(outcome.get("d")).toBe("AGENT_WORKSPACE_VISION_BUSY");

    for (const release of releaseStuck) release();
    await vi.advanceTimersByTimeAsync(0);
    settleInto(outcome, "e");
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome.get("e")).toBe("ok");
  });
});
