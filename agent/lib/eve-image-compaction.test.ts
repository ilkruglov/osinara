/**
 * Images in Eve's compaction: tests of the vendored token estimate and resumption guard.
 *
 * Constructs covered:
 * - `estimateTokens` counts an image part as what the provider bills (DeepSeek: at most 1 024
 *   tokens), not as its base64 text: a photo of 300 KB read as 80k tokens and started a compaction
 *   on an ordinary turn (review, 4 December 2026). The same for an image in a tool result.
 * - `shouldCompact` stays quiet for a photo turn in a session far below the threshold.
 * - The resumption guard brings back the last user message that carries images: it took only text
 *   messages, so a compaction answered the question before the one with the photo.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

interface TokenEstimate {
  estimateTokens(messages: unknown): number;
}
interface Compaction {
  compactMessages(
    messages: unknown[],
    model: unknown,
    config: unknown,
    ...rest: unknown[]
  ): Promise<unknown[]>;
  shouldCompact(messages: unknown[], config: unknown): boolean;
}

async function vendored<T>(path: string): Promise<T> {
  return (await import(pathToFileURL(resolve(`vendor/eve/dist/src/harness/${path}`)).href)) as T;
}

/** A base64 string of the size of a 1280 px photo. */
const PHOTO_BASE64 = "A".repeat(400_000);

const photoMessage = {
  content: [
    { text: "что на фото?", type: "text" },
    { data: PHOTO_BASE64, filename: "current-1.jpg", mediaType: "image/jpeg", type: "file" },
  ],
  role: "user",
};

const screenshotResult = {
  content: [
    {
      output: {
        type: "content",
        value: [
          { text: '{"path":"shots/look-1.png"}', type: "text" },
          { data: { data: PHOTO_BASE64, type: "data" }, mediaType: "image/png", type: "file" },
        ],
      },
      toolCallId: "c1",
      toolName: "browser_look",
      type: "tool-result",
    },
  ],
  role: "tool",
};

const SUMMARY = "Итог: обсуждали фото.";
function summaryModel() {
  return {
    async doGenerate() {
      return {
        content: [{ text: SUMMARY, type: "text" }],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
      };
    },
    async doStream() {
      throw new Error("not used");
    },
    modelId: "summary",
    provider: "test",
    specificationVersion: "v2",
    supportedUrls: {},
  };
}

describe("images in Eve's compaction", () => {
  it("counts an image part at the provider's price, not its base64 length", async () => {
    const { estimateTokens } = await vendored<TokenEstimate>("token-estimate.js");

    expect(estimateTokens([photoMessage])).toBeLessThan(1_200);
    expect(estimateTokens([screenshotResult])).toBeLessThan(1_200);
    expect(estimateTokens([photoMessage])).toBeGreaterThanOrEqual(1_024);
  }, 30_000);

  it("does not compact a session far below the threshold for a photo turn", async () => {
    const { shouldCompact } = await vendored<Compaction>("compaction.js");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const messages = [{ content: "привет", role: "user" }, photoMessage];

    expect(
      shouldCompact(messages, {
        lastKnownInputTokens: 40_000,
        lastKnownPromptMessageCount: 1,
        recentWindowSize: 10,
        threshold: 120_000,
        thresholdPercent: 0.75,
      }),
    ).toBe(false);
    vi.restoreAllMocks();
  }, 30_000);

  it("brings back the last user message with its photo after a compaction", async () => {
    const { compactMessages } = await vendored<Compaction>("compaction.js");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const messages = [
      { content: "прошлый вопрос", role: "user" },
      { content: "прошлый ответ", role: "assistant" },
      photoMessage,
      { content: "Смотрю.", role: "assistant" },
    ];

    // A manual compaction keeps one recent message: the photo message goes to the summary.
    const out = await compactMessages(
      messages,
      summaryModel(),
      { recentWindowSize: 10, threshold: 120_000, thresholdPercent: 0.75 },
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );

    expect(out.at(-1)).toBe(photoMessage);
    vi.restoreAllMocks();
  }, 30_000);
});
