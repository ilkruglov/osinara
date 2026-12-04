/**
 * DeepSeek Search API client (`/v1/tools/search`; plan 2026-12-03, part 3).
 *
 * Constructs covered:
 * - One POST with the model key; results come back bounded: title, address, site, date and the
 *   summary DeepSeek writes for a model, nothing for display only; a summary over 3 000 characters
 *   is cut and marked (probe P1 had summaries of 1 647 to 2 635 characters).
 * - An empty result is an answer ("nothing found"), not a failure.
 * - The query is checked before the network: at most 128 characters, as the API allows.
 * - Each documented status becomes a stable code: a rejected query, a key, the balance, and a
 *   temporary outage (408, 429, 5xx); none of them is retried here.
 */
import { describe, expect, it, vi } from "vitest";

import { createDeepSeekSearchClient } from "./deepseek-search-client.js";

const RESULT = {
  authority: 3,
  content: "",
  date: "2026-11-15T16:00:00+00:00",
  rerank_score: 2.4,
  site_icon: "https://cdn.deepseek.com/site-icons/deepseek.com",
  site_name: "DeepSeek",
  snippet: "Короткая подпись для интерфейса",
  summary: "Подробная сводка для модели",
  title: "DeepSeek-V4.1-Flash",
  url: "https://api-docs.deepseek.com/news/news260910",
};

describe("DeepSeek Search API client", () => {
  it("asks the Search API once and returns bounded results for the model", async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        results: [
          RESULT,
          { ...RESULT, summary: "я".repeat(5_000), url: "https://example.org/long" },
          { ...RESULT, summary: "ю".repeat(2_635), url: "https://example.org/p1" },
          { ...RESULT, url: "javascript:alert(1)" },
          { ...RESULT, url: "https://user:secret@example.org/" },
        ],
      }),
    );
    const search = createDeepSeekSearchClient({ apiKey: "test-secret", fetch });

    const found = await search({ maxResults: 5, query: "DeepSeek V4.1 Flash site:deepseek.com" });

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.deepseek.com/v1/tools/search");
    expect(init.redirect).toBe("error");
    expect(init.headers).toMatchObject({ authorization: "Bearer test-secret" });
    expect(JSON.parse(String(init.body))).toEqual({
      count: 5,
      query: "DeepSeek V4.1 Flash site:deepseek.com",
    });
    expect(found.results).toEqual([
      {
        date: RESULT.date,
        site: "DeepSeek",
        summary: "Подробная сводка для модели",
        title: "DeepSeek-V4.1-Flash",
        url: RESULT.url,
      },
      expect.objectContaining({ truncated: true, url: "https://example.org/long" }),
      expect.objectContaining({ summary: "ю".repeat(2_635), url: "https://example.org/p1" }),
    ]);
    expect(found.results[1]?.summary).toHaveLength(3_000);
    expect(found.results[2]).not.toHaveProperty("truncated");
  });

  it("answers an empty search as nothing found, not as a failure", async () => {
    const search = createDeepSeekSearchClient({
      apiKey: "test",
      fetch: async () => Response.json({ results: [] }),
    });

    await expect(search({ query: "нет такого" })).resolves.toEqual({ results: [] });
  });

  it("refuses an empty or over-long query and a missing key before the network", async () => {
    const fetch = vi.fn();
    const search = createDeepSeekSearchClient({ apiKey: "test", fetch });

    await expect(search({ query: "   " })).rejects.toMatchObject({
      code: "AGENT_WEB_SEARCH_INPUT_INVALID",
    });
    await expect(search({ query: "я".repeat(129) })).rejects.toMatchObject({
      code: "AGENT_WEB_SEARCH_INPUT_INVALID",
    });
    await expect(
      createDeepSeekSearchClient({ apiKey: "", fetch })({ query: "Eve" }),
    ).rejects.toMatchObject({ code: "AGENT_WEB_SEARCH_NOT_CONFIGURED" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [400, "AGENT_WEB_SEARCH_INPUT_INVALID"],
    [401, "AGENT_WEB_SEARCH_NOT_CONFIGURED"],
    [402, "AGENT_WEB_SEARCH_BALANCE_EXHAUSTED"],
    [408, "AGENT_WEB_SEARCH_UNAVAILABLE"],
    [429, "AGENT_WEB_SEARCH_UNAVAILABLE"],
    [500, "AGENT_WEB_SEARCH_UNAVAILABLE"],
    [504, "AGENT_WEB_SEARCH_UNAVAILABLE"],
  ])("names status %i with a code of its own, without a retry", async (status, code) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetch = vi.fn(async () =>
      Response.json({ error: { message: "отказ", type: "invalid_request_error" } }, { status }),
    );

    await expect(
      createDeepSeekSearchClient({ apiKey: "test", fetch })({ query: "Eve" }),
    ).rejects.toMatchObject({ code });
    expect(fetch).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("fails honestly on a body that is not the documented answer, with a log line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const search = createDeepSeekSearchClient({
      apiKey: "test",
      fetch: async () => Response.json({ type: "message", content: [] }),
    });

    await expect(search({ query: "Eve" })).rejects.toMatchObject({
      code: "AGENT_WEB_SEARCH_FAILED",
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("AGENT_WEB_SEARCH_RESPONSE_INVALID"));
    warn.mockRestore();
  });

  it("answers a body broken while reading as try later", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const broken = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"results":['));
        controller.error(new DOMException("The operation was aborted.", "AbortError"));
      },
    });
    const search = createDeepSeekSearchClient({
      apiKey: "test",
      fetch: async () => new Response(broken, { status: 200 }),
    });

    await expect(search({ query: "Eve" })).rejects.toMatchObject({
      code: "AGENT_WEB_SEARCH_UNAVAILABLE",
    });
    warn.mockRestore();
  });

  it("stops at the turn's cancellation and at its own deadline, without a retry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const hanging = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const cancelled = new AbortController();
    const pending = createDeepSeekSearchClient({ apiKey: "test", fetch: hanging })({
      abortSignal: cancelled.signal,
      query: "Eve",
    });
    cancelled.abort();
    await expect(pending).rejects.toMatchObject({ code: "AGENT_WEB_SEARCH_UNAVAILABLE" });

    await expect(
      createDeepSeekSearchClient({ apiKey: "test", fetch: hanging, timeoutMs: 20 })({
        query: "Eve",
      }),
    ).rejects.toMatchObject({ code: "AGENT_WEB_SEARCH_UNAVAILABLE" });
    expect(hanging).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
