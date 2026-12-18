/**
 * Search by image: one model call with the picture and DeepSeek's server search (plan 2026-12-03,
 * part 3; moved to the Responses API on 17 December 2026, probe in `.tmp/diag/dec17/`).
 *
 * Constructs covered:
 * - The request: the configured model on the Responses API, reasoning off, the picture and the
 *   question in one user message, `deepseek_web_search` declared.
 * - A search counts only by a completed image search call (`kind` image_search or
 *   deep_image_search) with at least one page; a failed or empty image search, or pages a text
 *   search found for the model's own guess, mean "nothing found by the picture", whatever the model
 *   wrote (review of part 3, 4 December 2026).
 * - An answer the model did not finish is marked; a broken body is "try later"; a body of another
 *   shape leaves a log line.
 * - The found pages come back bounded (title, address, site); the answer is the model's text built on
 *   them.
 * - Statuses become stable codes; nothing is retried here.
 */
import { describe, expect, it, vi } from "vitest";

import { createDeepSeekImageSearchClient } from "./deepseek-image-search-client.js";

const IMAGE = { base64: "QUJD", mediaType: "image/jpeg" };

function imageSearchCall(sources: unknown[], extra: Record<string, unknown> = {}) {
  return {
    action: { queries: [], sources, type: "search" },
    id: "srvtoolu_is_1",
    kind: "image_search",
    status: "completed",
    type: "web_search_call",
    ...extra,
  };
}

function message(text: string, annotations: unknown[] = []) {
  return {
    content: [{ annotations, text, type: "output_text" }],
    id: "msg_1",
    role: "assistant",
    status: "completed",
    type: "message",
  };
}

/** One search by `IMAGE` that DeepSeek answers with `payload`. */
function searchAnswered(payload: unknown) {
  return createDeepSeekImageSearchClient({
    apiKey: "test",
    fetch: async () => Response.json(payload),
    modelId: "deepseek-flash",
  })({ image: IMAGE });
}

function answer(imageSearches: number, extraOutput: unknown[] = []) {
  return {
    object: "response",
    output: [
      imageSearchCall([
        {
          image_url: "https://upload.wikimedia.org/mona.jpg",
          site_name: "Википедия",
          title: "Мона Лиза",
          type: "url",
          url: "https://ru.wikipedia.org/wiki/Мона_Лиза",
        },
        { title: "bad", type: "url", url: "javascript:alert(1)" },
      ]),
      message("Это «Мона Лиза» Леонардо да Винчи, хранится в Лувре."),
      ...extraOutput,
    ],
    status: "completed",
    usage: {
      input_tokens: 15_837,
      output_tokens: 199,
      server_tool_use: { tool_fetch: 0, tool_image_search: imageSearches, tool_search: 0 },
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
    expect(url).toBe("https://api.deepseek.com/responses");
    expect(init.headers).toMatchObject({ authorization: "Bearer test-secret" });
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      input: [
        {
          content: [
            { image_url: "data:image/jpeg;base64,QUJD", type: "input_image" },
            { text: "Что это за картина?", type: "input_text" },
          ],
          role: "user",
        },
      ],
      instructions: expect.any(String),
      max_output_tokens: 2_000,
      model: "deepseek-flash",
      reasoning: { effort: "none" },
      stream: false,
      tools: [{ type: "deepseek_web_search" }],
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
    // DeepSeek leaves `server_tool_use` out when every count is zero (guides/web_tools).
    const { server_tool_use: _omitted, ...usage } = answer(0).usage;
    for (const payload of [answer(0), { ...answer(1), usage }]) {
      await expect(searchAnswered(payload)).resolves.toEqual({
        answer: "",
        found: false,
        sources: [],
      });
    }
  });

  it("counts neither a failed image search nor pages a text search found for a guess", async () => {
    const guess = message("Это мем Hide the Pain Harold.");
    const usage = { server_tool_use: { tool_image_search: 1, tool_search: 1 } };
    const failedImageSearch = {
      object: "response",
      output: [
        imageSearchCall([{ title: "Harold", type: "url", url: "https://example.com/harold" }], {
          error: { code: "unavailable" },
          status: "failed",
        }),
        guess,
      ],
      status: "completed",
      usage,
    };
    const textSearchForGuess = {
      object: "response",
      output: [
        imageSearchCall([]),
        {
          action: {
            queries: ["Hide the Pain Harold"],
            sources: [
              {
                title: "Hide the Pain Harold",
                type: "url",
                url: "https://knowyourmeme.com/memes/hide-the-pain-harold",
              },
            ],
            type: "search",
          },
          id: "srvtoolu_s_2",
          kind: "search",
          status: "completed",
          type: "web_search_call",
        },
        guess,
      ],
      status: "completed",
      usage,
    };
    for (const payload of [failedImageSearch, textSearchForGuess]) {
      await expect(searchAnswered(payload)).resolves.toEqual({
        answer: "",
        found: false,
        sources: [],
      });
    }
  });

  // The probe of 17 December 2026: its keys are copied here, the values trimmed.
  it("counts the probe's own shape", async () => {
    const probe = {
      background: false,
      error: null,
      id: "a333ca5f",
      incomplete_details: null,
      model: "deepseek-flash",
      object: "response",
      output: [
        {
          action: {
            queries: [],
            sources: [
              {
                image_url: "https://upload.wikimedia.org/mona.jpg",
                published_at: "2026-12-17T00:00:00+00:00",
                site_icon: "https://cdn.deepseek.com/site-icons/wikidata.org",
                site_name: "Wikidata",
                snippet: "Mona Lisa",
                title: "Mona Lisa (Q12418)",
                type: "url",
                url: "https://www.wikidata.org/wiki/Q12418",
              },
            ],
            type: "search",
          },
          error: null,
          id: "srvtoolu_is_00",
          kind: "image_search",
          status: "completed",
          type: "web_search_call",
        },
        {
          content: [
            {
              annotations: [
                {
                  end_index: 16,
                  start_index: 0,
                  title: "Mona Lisa (Q12418)",
                  type: "url_citation",
                  url: "https://www.wikidata.org/wiki/Q12418",
                },
              ],
              logprobs: [],
              text: "Это «Мона Лиза» .",
              type: "output_text",
            },
          ],
          id: "msg_00",
          phase: "final_answer",
          role: "assistant",
          status: "completed",
          type: "message",
        },
      ],
      status: "completed",
      store: false,
      usage: {
        input_tokens: 15_837,
        input_tokens_details: { cached_tokens: 256 },
        output_tokens: 199,
        output_tokens_details: { reasoning_tokens: 0 },
        server_tool_use: { tool_fetch: 0, tool_image_search: 1, tool_search: 0 },
        total_tokens: 16_036,
      },
    };
    await expect(searchAnswered(probe)).resolves.toEqual({
      answer: "Это «Мона Лиза» .",
      found: true,
      sources: [
        {
          site: "Wikidata",
          title: "Mona Lisa (Q12418)",
          url: "https://www.wikidata.org/wiki/Q12418",
        },
      ],
    });
  });

  it("marks an answer longer than it passes on", async () => {
    const long = answer(1, [message("я".repeat(5_000))]);
    const found = await searchAnswered(long);

    expect(found.answer).toHaveLength(4_000);
    expect(found.truncated).toBe(true);
  });

  it("marks an answer the model did not finish", async () => {
    const cut = {
      ...answer(1),
      incomplete_details: { reason: "max_output_tokens" },
      status: "incomplete",
    };
    await expect(searchAnswered(cut)).resolves.toMatchObject({
      found: true,
      truncated: true,
    });
  });

  // DeepSeek's content review: `incomplete` with `content_filter`, and `output` keeps only the
  // search calls (guides/web_tools, Responses API, 17 December 2026).
  it("names a refusal of DeepSeek's content review, with or without pages found", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const refused = {
      ...answer(1),
      incomplete_details: { reason: "content_filter" },
      status: "incomplete",
    };
    const withPages = { ...refused, output: refused.output.slice(0, 1) };
    const withoutPages = { ...refused, output: [], usage: { input_tokens: 10, output_tokens: 0 } };
    for (const payload of [withPages, withoutPages]) {
      await expect(searchAnswered(payload)).rejects.toMatchObject({
        code: "AGENT_IMAGE_SEARCH_REFUSED",
      });
    }
    warn.mockRestore();
  });

  it("leaves out what the model wrote before its search", async () => {
    const commentary = { ...message("Похоже на мем Harold, проверю."), phase: "commentary" };
    const final = { ...message("Это «Мона Лиза»."), phase: "final_answer" };
    const base = answer(1);
    const payload = { ...base, output: [commentary, base.output[0], final] };
    await expect(searchAnswered(payload)).resolves.toMatchObject({
      answer: "Это «Мона Лиза».",
      found: true,
    });
  });

  /** The sources of an answer `text` over pages 1-10, with citations as [page, start_index]. */
  async function sourcesCiting(text: string, citations: [number, number][]) {
    const pages = Array.from({ length: 10 }, (_, index) => ({
      title: `Страница ${index + 1}`,
      type: "url",
      url: `https://example.com/${index + 1}`,
    }));
    const annotations = citations.map(([page, start]) => ({
      end_index: start + 16,
      start_index: start,
      title: "",
      type: "url_citation",
      url: `https://example.com/${page}`,
    }));
    const payload = { ...answer(1), output: [imageSearchCall(pages), message(text, annotations)] };
    const found = await searchAnswered(payload);
    return found.sources.map((source) => source.url);
  }
  const page = (...numbers: number[]) => numbers.map((n) => `https://example.com/${n}`);

  it("keeps the pages the answer cites when there are more than it passes on", async () => {
    await expect(
      sourcesCiting("Это «Мона Лиза».", [
        [9, 0],
        [10, 0],
      ]),
    ).resolves.toEqual(page(9, 10, 1, 2, 3, 4, 5, 6));
  });

  // Repeat review of 17 December 2026: the pages a cut tail cites must not push out the one the
  // visible part cites.
  it("puts first the pages the answer cites earliest", async () => {
    const text = `Это «Мона Лиза».${"я".repeat(5_000)}`;
    const tail = [1, 2, 3, 4, 5, 6, 7, 8].map((n): [number, number] => [n, 4_600]);

    await expect(sourcesCiting(text, [...tail, [9, 0]])).resolves.toEqual(
      page(9, 1, 2, 3, 4, 5, 6, 7),
    );
  });

  it("answers a body broken while reading as try later, and logs a body of another shape", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const broken = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"object":"resp'));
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

    for (const payload of [
      { error: { message: "x" }, type: "error" },
      { ...answer(1), error: { code: "server_error" }, status: "failed" },
    ]) {
      warn.mockClear();
      await expect(searchAnswered(payload)).rejects.toMatchObject({
        code: "AGENT_IMAGE_SEARCH_FAILED",
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("AGENT_IMAGE_SEARCH_RESPONSE_INVALID"),
      );
    }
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
