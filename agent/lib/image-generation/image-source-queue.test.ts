/**
 * Sources of a picture are decoded in the one queue of the process.
 *
 * Constructs covered:
 * - `prepareUploadReference` calls of different chats, and `modelImage` between them, wait for each
 *   other.
 * - A source decoded for too long is refused as that source's fault, and the next one goes on.
 * - No decode starts once the header came past the deadline.
 * - While a given-up decode still runs, a source is refused at once with a code of its own: nothing
 *   was sent to the provider, so the operation fails for certain and the source is not blamed. The
 *   given-up decode leaves a line in the log: until it ends, no picture opens at all.
 * - A turn cancelled while its source waited orders no paid picture.
 */
import { setImmediate } from "node:timers/promises";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { falClient, falQueue, IMAGE_REQUEST } from "./fal-queue.test-fixtures.js";

let active = 0;
let mostAtOnce = 0;
const order: string[] = [];
const encoded: string[] = [];
const limits: number[] = [];
const releaseStuck: (() => void)[] = [];

/**
 * A sharp stand-in: "slow" ends by sharp's time limit, "stuck" ends when it is released, "overdue"
 * reads its header past the deadline before the deadline's timer runs.
 */
vi.mock("sharp", () => ({
  default: (bytes: Uint8Array) => {
    const name = new TextDecoder().decode(bytes);
    const pipeline = {
      flatten: () => pipeline,
      jpeg: () => pipeline,
      async metadata() {
        order.push(name);
        active += 1;
        mostAtOnce = Math.max(mostAtOnce, active);
        if (name === "overdue") vi.advanceTimersByTime(20_001);
        await Promise.resolve();
        return { format: "jpeg", hasAlpha: false };
      },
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
vi.mock("../attachments/telegram-vision-attachment.js", () => ({
  validateVisionImageBytes: async () => "image/jpeg",
}));

const { modelImage } = await import("../attachments/model-image.js");
const { prepareUploadReference } = await import("./image-editing-input.js");
const { settleProviderFailure } = await import("./image-generation-failures.js");

const bytes = (name: string) => new TextEncoder().encode(name);
const source = (name: string, index = 0) =>
  prepareUploadReference({ bytes: bytes(name), mediaType: "image/jpeg" }, index);
const BAD_SOURCE = { code: "AGENT_IMAGE_EDITING_INPUT_INVALID" };

beforeEach(() => {
  active = 0;
  mostAtOnce = 0;
  for (const seen of [order, encoded, limits, releaseStuck]) seen.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.useRealTimers();
  // The queue lives in the process: a decode left stuck would refuse the next test's sources.
  for (const release of releaseStuck) release();
  await setImmediate();
  vi.restoreAllMocks();
});

it("decodes the sources of several chats and an image for the model one at a time", async () => {
  const results = await Promise.allSettled([
    source("a"),
    source("slow"),
    modelImage(bytes("m")),
    source("b"),
  ]);

  expect(results.map((result) => result.status)).toEqual([
    "fulfilled",
    "rejected",
    "fulfilled",
    "fulfilled",
  ]);
  expect((results[1] as PromiseRejectedResult).reason).toMatchObject(BAD_SOURCE);
  expect([...order].sort()).toEqual(["a", "b", "m", "slow"]);
  expect(mostAtOnce).toBe(1);
  expect(limits).toEqual([15, 15, 15, 15]);
});

it("gives a hung source up and refuses the next one without blaming it or leaving a paid doubt", async () => {
  vi.useFakeTimers();
  const hung = source("stuck", 1).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(20_000);
  await expect(hung).resolves.toMatchObject({ ...BAD_SOURCE, contract: { field: "images[1]" } });
  expect(vi.mocked(console.error).mock.calls).toEqual([
    [JSON.stringify({ code: "AGENT_IMAGE_DECODE_GIVEN_UP" })],
  ]);

  const next = await source("next").catch((error: unknown) => error);
  expect(next).toMatchObject({
    code: "AGENT_IMAGE_EDITING_BUSY",
    contract: { category: "operation", retryable: false, sideEffectStatus: "not_started" },
  });
  const operations = { markAmbiguous: vi.fn(), markFailed: vi.fn() };
  await expect(settleProviderFailure(operations, "key", next)).rejects.toBe(next);
  expect(operations.markFailed).toHaveBeenCalledWith("key", "AGENT_IMAGE_EDITING_BUSY");
  expect(operations.markAmbiguous).not.toHaveBeenCalled();

  for (const release of releaseStuck) release();
  await vi.advanceTimersByTimeAsync(0);
  await expect(source("after")).resolves.toBeInstanceOf(Buffer);
});

it("starts no decode of a source whose header came past the deadline", async () => {
  // Only the clock is fake: the real 20 s timer stays far away while the header comes late.
  vi.useFakeTimers({ toFake: ["performance"] });
  await expect(source("overdue")).rejects.toMatchObject(BAD_SOURCE);
  expect(encoded).toEqual([]);
});

it("orders no picture for a turn cancelled while its source waited in the queue", async () => {
  const queue = falQueue();
  const turn = new AbortController();
  const ahead = modelImage(bytes("stuck"));
  await vi.waitFor(() => expect(releaseStuck).toHaveLength(1));
  const drawing = falClient(queue)
    .generate({
      ...IMAGE_REQUEST,
      abortSignal: turn.signal,
      referenceImages: [{ bytes: bytes("a"), mediaType: "image/jpeg" }],
    })
    .catch((error: unknown) => error);
  // Past the check of its bytes: the source is in the queue, behind the stuck one.
  await setImmediate();
  turn.abort();
  releaseStuck[0]!();
  await ahead;

  const cancelled = await drawing;
  expect(queue.calls.map((call) => call.url)).toEqual([]);
  const operations = { markAmbiguous: vi.fn(), markFailed: vi.fn() };
  await expect(settleProviderFailure(operations, "key", cancelled)).rejects.toMatchObject({
    code: "AGENT_IMAGE_GENERATION_CANCELLED",
    contract: { retryable: false, sideEffectStatus: "not_started" },
  });
  expect(operations.markFailed).toHaveBeenCalledWith("key", "AGENT_IMAGE_GENERATION_CANCELLED");
  expect(operations.markAmbiguous).not.toHaveBeenCalled();
});
