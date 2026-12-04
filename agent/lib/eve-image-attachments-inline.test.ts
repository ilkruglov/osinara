/**
 * Eve and image bytes: tests of the vendored attachment staging and tool result events.
 *
 * Constructs covered:
 * - `stageAttachmentsForAdapter` leaves an image file part with its bytes in the message instead of
 *   writing it to `/workspace/attachments`: the sandbox root is read-only (1.8.29), so the write
 *   failed and the turn with a photo broke. Workflow stores the bytes once by hash (3 December 2026).
 * - Other files are staged as before.
 * - The `action.result` event of a tool that returned an image carries no image bytes: the stream
 *   stored every screenshot whole, past the payload blobs (review, 4 December 2026).
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

interface Staging {
  stageAttachmentsForAdapter(
    content: unknown,
    sandbox: unknown,
    adapterContext: unknown,
  ): Promise<{ data: unknown; mediaType?: string; type: string }[]>;
}

interface ActionResults {
  createRuntimeToolResultFromMessagePart(part: unknown): { output: unknown };
  createRuntimeToolResultFromValue(value: unknown): { output: unknown };
}

async function staging(): Promise<Staging> {
  const url = pathToFileURL(resolve("vendor/eve/dist/src/harness/attachment-staging.js")).href;
  return (await import(url)) as Staging;
}

async function actionResults(): Promise<ActionResults> {
  const url = pathToFileURL(resolve("vendor/eve/dist/src/harness/action-result-helpers.js")).href;
  return (await import(url)) as ActionResults;
}

const IMAGE_BASE64 = "A".repeat(10_000);

describe("Eve attachment staging", () => {
  it("keeps an image inline and stages other files", async () => {
    const { stageAttachmentsForAdapter } = await staging();
    const sandbox = {
      resolvePath: (path: string) => path,
      writeBinaryFile: vi.fn(async () => undefined),
    };
    const image = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const documentReference = {
      data: { reference: { openai: "file-api-1" }, type: "reference" },
      filename: "contract.pdf",
      mediaType: "application/pdf",
      type: "file",
    };
    const text = new TextEncoder().encode("заметка");

    const staged = await stageAttachmentsForAdapter(
      [
        { text: "что на фото?", type: "text" },
        { data: image, filename: "photo.jpg", mediaType: "image/jpeg", type: "file" },
        { data: text, filename: "note.txt", mediaType: "text/plain", type: "file" },
        documentReference,
      ],
      sandbox,
      {},
    );

    expect(staged[1]).toMatchObject({ data: image, mediaType: "image/jpeg", type: "file" });
    // A document referenced by its DeepSeek file id has no bytes to stage (plan 2026-12-03, part 2).
    expect(staged[3]).toEqual(documentReference);
    expect(sandbox.writeBinaryFile).toHaveBeenCalledTimes(1);
    expect(sandbox.writeBinaryFile).toHaveBeenCalledWith(
      expect.objectContaining({ path: expect.stringContaining("note.txt") }),
    );
    // The first import of a vendored module is slow in a full parallel run (timed out at 5 s).
  }, 30_000);
});

describe("Eve tool result events", () => {
  it("carries no image bytes in the event of a tool that returned an image", async () => {
    const { createRuntimeToolResultFromMessagePart, createRuntimeToolResultFromValue } =
      await actionResults();

    const raw = createRuntimeToolResultFromValue({
      callId: "c1",
      output: { image: { base64: IMAGE_BASE64, mediaType: "image/png" }, path: "shots/look-1.png" },
      toolName: "browser_look",
    });
    const projected = createRuntimeToolResultFromMessagePart({
      output: {
        type: "content",
        value: [
          { text: "{}", type: "text" },
          { data: { data: IMAGE_BASE64, type: "data" }, mediaType: "image/png", type: "file" },
        ],
      },
      toolCallId: "c1",
      toolName: "browser_look",
      type: "tool-result",
    });

    for (const event of [raw, projected]) {
      expect(JSON.stringify(event.output)).not.toContain(IMAGE_BASE64);
      expect(JSON.stringify(event.output)).toContain("image/png");
    }
    expect(raw.output).toMatchObject({ path: "shots/look-1.png" });
  }, 30_000);
});
