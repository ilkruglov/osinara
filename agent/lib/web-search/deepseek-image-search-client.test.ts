/**
 * Search by image: one model call with the picture and DeepSeek's server search (plan 2026-12-03,
 * part 3; probe P7).
 *
 * Constructs covered:
 * - The request: the configured model on the Anthropic-compatible endpoint, thinking off, the
 *   picture and the question in one user message, `deepseek_web_search` declared.
 * - A search counts only by a result block of an image search (`kind` image_search or
 *   deep_image_search) with at least one page; a failed or empty image search, or pages a text
 *   search found for the model's own guess, mean "nothing found by the picture", whatever the model
 *   wrote (review of part 3, 4 December 2026).
 * - An answer cut by `max_tokens` is marked; a broken body is "try later"; a body of another shape
 *   leaves a log line.
 * - The found pages come back bounded (title, address, site); the answer is the model's text built on
 *   them.
 * - Statuses become stable codes; nothing is retried here.
 */
import { describe, expect, it, vi } from "vitest";

import { createDeepSeekImageSearchClient } from "./deepseek-image-search-client.js";

const IMAGE = { base64: "QUJD", mediaType: "image/jpeg" };

function answer(imageSearches: number, extraBlocks: unknown[] = []) {
  return {
    content: [
      {
        id: "srvtoolu_1",
        input: { action: "search", queries: [] },
        kind: "image_search",
        name: "deepseek_web_search",
        type: "server_tool_use",
      },
      {
        content: [
          {
            image_url: "https://upload.wikimedia.org/mona.jpg",
            kind: "image_search",
            site_name: "Википедия",
            title: "Мона Лиза",
            type: "web_search_result",
            url: "https://ru.wikipedia.org/wiki/Мона_Лиза",
          },
          { title: "bad", type: "web_search_result", url: "javascript:alert(1)" },
        ],
        tool_use_id: "srvtoolu_1",
        type: "web_search_tool_result",
      },
      { text: "Это «Мона Лиза» Леонардо да Винчи, хранится в Лувре.", type: "text" },
      ...extraBlocks,
    ],
    stop_reason: "end_turn",
    type: "message",
    usage: {
      input_tokens: 18_283,
      output_tokens: 382,
      server_tool_use: { tool_image_search: imageSearches, web_search_requests: 1 },
    },
  };
}

describe("DeepSeek search by image", () => {
  it("asks the model once with the picture and the server search, and returns the found pages", async () => {
    const fetch = vi.fn(async () => Response.json(answer(1)));
    const search = createDeepSeekImageSearchClient({
      apiKey: "test-secret",
      fetch,
      modelId: "deepseek-flash",
    });

    const found = await search({ image: IMAGE, question: "Что это за картина?" });

    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.deepseek.com/anthropic/v1/messages");
    expect(init.headers).toMatchObject({ "x-api-key": "test-secret" });
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      messages: [
        {
          content: [
            { source: { data: "QUJD", media_type: "image/jpeg", type: "base64" }, type: "image" },
            { text: expect.stringContaining("Что это за картина?"), type: "text" },
          ],
          role: "user",
        },
      ],
      model: "deepseek-flash",
      stream: false,
      thinking: { type: "disabled" },
      tools: [{ name: "deepseek_web_search", type: "deepseek_web_search" }],
    });
    expect(found).toEqual({
      answer: "Это «Мона Лиза» Леонардо да Винчи, хранится в Лувре.",
      found: true,
      sources: [
        {
          site: "Википедия",
          title: "Мона Лиза",
          url: new URL("https://ru.wikipedia.org/wiki/Мона_Лиза").href,
        },
      ],
    });
  });

  it("says nothing was found by the picture when DeepSeek ran no image search", async () => {
    const search = createDeepSeekImageSearchClient({
      apiKey: "test",
      fetch: async () => Response.json(answer(0)),
      modelId: "deepseek-flash",
    });

    await expect(search({ image: IMAGE })).resolves.toEqual({
      answer: "",
      found: false,
      sources: [],
    });
  });

  it("counts neither a failed image search nor pages a text search found for a guess", async () => {
    const guess = { text: "Это мем Hide the Pain Harold.", type: "text" };
    const failedImageSearch = {
      content: [
        { id: "s1", kind: "image_search", name: "deepseek_web_search", type: "server_tool_use" },
        {
          content: { error_code: "unavailable", type: "web_search_tool_result_error" },
          kind: "image_search",
          tool_use_id: "s1",
          type: "web_search_tool_result",
        },
        guess,
      ],
      type: "message",
      usage: { server_tool_use: { tool_image_search: 1 } },
    };
    const textSearchForGuess = {
      content: [
        { content: [], kind: "image_search", tool_use_id: "s1", type: "web_search_tool_result" },
        {
          content: [
            {
              kind: "search",
              title: "Hide the Pain Harold",
              type: "web_search_result",
              url: "https://knowyourmeme.com/memes/hide-the-pain-harold",
            },
          ],
          kind: "search",
          tool_use_id: "s2",
          type: "web_search_tool_result",
        },
        guess,
      ],
      type: "message",
      usage: { server_tool_use: { tool_image_search: 1, tool_search: 1 } },
    };
    for (const payload of [failedImageSearch, textSearchForGuess]) {
      const search = createDeepSeekImageSearchClient({
        apiKey: "test",
        fetch: async () => Response.json(payload),
        modelId: "deepseek-flash",
      });

      await expect(search({ image: IMAGE })).resolves.toEqual({
        answer: "",
        found: false,
        sources: [],
      });
    }
  });

  // Repeat review of part 3: in probe P7 (4 December 2026) only the blocks carry `kind`, the result
  // items do not; their keys are copied here, the values trimmed.
  it("counts the probe's own shape, where only the result block names the image search", async () => {
    const probe = {
      content: [
        {
          caller: { type: "direct" },
          id: "srvtoolu_is_00",
          input: { action: "search", queries: [] },
          kind: "image_search",
          name: "deepseek_web_search",
          type: "server_tool_use",
        },
        {
          content: [
            {
              encrypted_content: "",
              image_url: "https://upload.wikimedia.org/mona.jpg",
              page_age: null,
              site_icon: null,
              site_name: "Wikipedia",
              snippet: "Mona Lisa",
              title: "Mona Lisa",
              type: "web_search_result",
              url: "https://en.wikipedia.org/wiki/Mona_Lisa",
            },
          ],
          kind: "image_search",
          tool_use_id: "srvtoolu_is_00",
          type: "web_search_tool_result",
        },
        { text: "Это «Мона Лиза».", type: "text" },
      ],
      stop_reason: "end_turn",
      type: "message",
      usage: { server_tool_use: { tool_image_search: 1, web_search_requests: 1 } },
    };
    const search = createDeepSeekImageSearchClient({
      apiKey: "test",
      fetch: async () => Response.json(probe),
      modelId: "deepseek-flash",
    });

    await expect(search({ image: IMAGE })).resolves.toEqual({
      answer: "Это «Мона Лиза».",
      found: true,
      sources: [
        { site: "Wikipedia", title: "Mona Lisa", url: "https://en.wikipedia.org/wiki/Mona_Lisa" },
      ],
    });
  });

  it("marks an answer longer than it passes on", async () => {
    const long = answer(1, [{ text: "я".repeat(5_000), type: "text" }]);
    const search = createDeepSeekImageSearchClient({
      apiKey: "test",
      fetch: async () => Response.json(long),
      modelId: "deepseek-flash",
    });

    const found = await search({ image: IMAGE });

    expect(found.answer).toHaveLength(4_000);
    expect(found.truncated).toBe(true);
  });

  it("marks an answer the token limit cut", async () => {
    const search = createDeepSeekImageSearchClient({
      apiKey: "test",
      fetch: async () => Response.json({ ...answer(1), stop_reason: "max_tokens" }),
      modelId: "deepseek-flash",
    });

    await expect(search({ image: IMAGE })).resolves.toMatchObject({
      found: true,
      truncated: true,
    });
  });

  it("answers a body broken while reading as try later, and logs a body of another shape", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const broken = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"type":"mess'));
        controller.error(new DOMException("The operation was aborted.", "AbortError"));
      },
    });
    await expect(
      createDeepSeekImageSearchClient({
        apiKey: "test",
        fetch: async () => new Response(broken, { status: 200 }),
        modelId: "deepseek-flash",
      })({ image: IMAGE }),
    ).rejects.toMatchObject({ code: "AGENT_IMAGE_SEARCH_UNAVAILABLE" });

    warn.mockClear();
    await expect(
      createDeepSeekImageSearchClient({
        apiKey: "test",
        fetch: async () => Response.json({ error: { message: "x" }, type: "error" }),
        modelId: "deepseek-flash",
      })({ image: IMAGE }),
    ).rejects.toMatchObject({ code: "AGENT_IMAGE_SEARCH_FAILED" });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("AGENT_IMAGE_SEARCH_RESPONSE_INVALID"),
    );
    warn.mockRestore();
  });

  it.each([
    [401, "AGENT_IMAGE_SEARCH_NOT_CONFIGURED"],
    [402, "AGENT_IMAGE_SEARCH_BALANCE_EXHAUSTED"],
    [429, "AGENT_IMAGE_SEARCH_UNAVAILABLE"],
    [503, "AGENT_IMAGE_SEARCH_UNAVAILABLE"],
    [400, "AGENT_IMAGE_SEARCH_FAILED"],
  ])("names status %i with a code of its own, without a retry", async (status, code) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetch = vi.fn(async () => Response.json({ error: { message: "отказ" } }, { status }));

    await expect(
      createDeepSeekImageSearchClient({ apiKey: "test", fetch, modelId: "deepseek-flash" })({
        image: IMAGE,
      }),
    ).rejects.toMatchObject({ code });
    expect(fetch).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("refuses a missing key before the network and a body of another shape after it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetch = vi.fn(async () => Response.json({ results: [] }));

    await expect(
      createDeepSeekImageSearchClient({ apiKey: "", fetch, modelId: "deepseek-flash" })({
        image: IMAGE,
      }),
    ).rejects.toMatchObject({ code: "AGENT_IMAGE_SEARCH_NOT_CONFIGURED" });
    expect(fetch).not.toHaveBeenCalled();

    await expect(
      createDeepSeekImageSearchClient({ apiKey: "test", fetch, modelId: "deepseek-flash" })({
        image: IMAGE,
      }),
    ).rejects.toMatchObject({ code: "AGENT_IMAGE_SEARCH_FAILED" });
    warn.mockRestore();
  });
});
