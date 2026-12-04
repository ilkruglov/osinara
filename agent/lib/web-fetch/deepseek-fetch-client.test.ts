/**
 * DeepSeek Fetch API client (`/v1/tools/fetch`; plan 2026-12-03, part 3).
 *
 * Constructs covered:
 * - One POST with the model key and the address alone; the page comes back as Markdown in parts
 *   of at most 40 000 characters, with its full length and where the next part starts.
 * - The address is checked before the network as the API requires: http or https with a host,
 *   no user name or password, at most 8 192 characters.
 * - A page DeepSeek could not get (404: unavailable, forbidden by the site, unsupported type such as
 *   a PDF, no text) and one its security policy refused (403) are named as such; temporary failures
 *   say "try later"; nothing is retried here.
 * - An answer past the body limit is refused, not cut silently; an empty page is an error, not an
 *   empty answer; a body broken while reading is "try later"; a body of another shape is logged.
 * - A page read once is kept 10 minutes by its address (owner, 4 December 2026): the parts of a long
 *   page come from one paid read and cannot shift if the page changes meanwhile; a failure is not
 *   kept, and the oldest pages go first past the size bound.
 */
import { describe, expect, it, vi } from "vitest";

import {
  WEB_FETCH_PART_CHARACTERS,
  createDeepSeekFetchClient,
  createPageCache,
} from "./deepseek-fetch-client.js";

describe("DeepSeek Fetch API client", () => {
  it("asks the Fetch API once and returns the page as Markdown", async () => {
    const fetch = vi.fn(async () =>
      Response.json({ content: "# Мона Лиза\n\nПортрет кисти Леонардо.", title: "Мона Лиза" }),
    );

    const page = await createDeepSeekFetchClient({ apiKey: "test-secret", fetch })({
      url: "https://en.wikipedia.org/wiki/Mona_Lisa",
    });

    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.deepseek.com/v1/tools/fetch");
    expect(init.redirect).toBe("error");
    expect(init.headers).toMatchObject({ authorization: "Bearer test-secret" });
    expect(JSON.parse(String(init.body))).toEqual({
      url: "https://en.wikipedia.org/wiki/Mona_Lisa",
    });
    expect(page).toEqual({
      content: "# Мона Лиза\n\nПортрет кисти Леонардо.",
      nextOffset: null,
      offset: 0,
      title: "Мона Лиза",
      totalCharacters: 36,
      url: "https://en.wikipedia.org/wiki/Mona_Lisa",
    });
  });

  it("returns a long page in parts with where the next one starts", async () => {
    const markdown = `${"а".repeat(WEB_FETCH_PART_CHARACTERS - 1)}📄${"б".repeat(10)}`;
    const read = createDeepSeekFetchClient({
      apiKey: "test",
      fetch: async () => Response.json({ content: markdown, title: "" }),
    });

    const first = await read({ url: "https://example.org/long" });
    // The part does not split the surrogate pair at its end.
    expect(first.content).toHaveLength(WEB_FETCH_PART_CHARACTERS - 1);
    expect(first.nextOffset).toBe(WEB_FETCH_PART_CHARACTERS - 1);
    expect(first.totalCharacters).toBe(markdown.length);

    const second = await read({ offset: first.nextOffset ?? 0, url: "https://example.org/long" });
    expect(second.content).toBe(`📄${"б".repeat(10)}`);
    expect(second.nextOffset).toBeNull();
  });

  it.each([
    "ftp://example.org/file",
    "https://user:secret@example.org/",
    "http://",
    "не адрес",
    `https://example.org/${"a".repeat(8_200)}`,
  ])("refuses %s before the network", async (url) => {
    const fetch = vi.fn();

    await expect(
      createDeepSeekFetchClient({ apiKey: "test", fetch })({ url }),
    ).rejects.toMatchObject({ code: "AGENT_WEB_FETCH_INPUT_INVALID" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [400, "AGENT_WEB_FETCH_INPUT_INVALID"],
    [401, "AGENT_WEB_FETCH_NOT_CONFIGURED"],
    [402, "AGENT_WEB_FETCH_BALANCE_EXHAUSTED"],
    [403, "AGENT_WEB_FETCH_REFUSED"],
    [404, "AGENT_WEB_FETCH_PAGE_UNAVAILABLE"],
    [429, "AGENT_WEB_FETCH_UNAVAILABLE"],
    [500, "AGENT_WEB_FETCH_UNAVAILABLE"],
    [504, "AGENT_WEB_FETCH_UNAVAILABLE"],
  ])("names status %i with a code of its own, without a retry", async (status, code) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetch = vi.fn(async () =>
      Response.json({ error: { message: "отказ", type: "invalid_request_error" } }, { status }),
    );

    await expect(
      createDeepSeekFetchClient({ apiKey: "test", fetch })({ url: "https://example.org/" }),
    ).rejects.toMatchObject({ code });
    expect(fetch).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("refuses an answer past the body limit and one that is not the documented shape", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const huge = createDeepSeekFetchClient({
      apiKey: "test",
      fetch: async () => new Response("x".repeat(64), { status: 200 }),
      maxResponseBytes: 32,
    });
    await expect(huge({ url: "https://example.org/" })).rejects.toMatchObject({
      code: "AGENT_WEB_FETCH_TOO_LARGE",
    });

    const odd = createDeepSeekFetchClient({
      apiKey: "test",
      fetch: async () => Response.json({ markdown: "нет поля content" }),
    });
    await expect(odd({ url: "https://example.org/" })).rejects.toMatchObject({
      code: "AGENT_WEB_FETCH_FAILED",
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("AGENT_WEB_FETCH_RESPONSE_INVALID"));
    warn.mockRestore();
  });

  it("names an empty page as unavailable and a body broken while reading as try later", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const empty = createDeepSeekFetchClient({
      apiKey: "test",
      fetch: async () => Response.json({ content: "  \n", title: "" }),
    });
    await expect(empty({ url: "https://example.org/" })).rejects.toMatchObject({
      code: "AGENT_WEB_FETCH_PAGE_UNAVAILABLE",
    });

    const broken = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"content":"# Нач'));
        controller.error(new DOMException("The operation was aborted.", "AbortError"));
      },
    });
    const cut = createDeepSeekFetchClient({
      apiKey: "test",
      fetch: async () => new Response(broken, { status: 200 }),
    });
    await expect(cut({ url: "https://example.org/" })).rejects.toMatchObject({
      code: "AGENT_WEB_FETCH_UNAVAILABLE",
    });
    warn.mockRestore();
  });

  it("reads a page once for 10 minutes, keeps no failure and drops the oldest past the bound", async () => {
    let now = 0;
    const cache = createPageCache({ maxCharacters: 150_000, now: () => now, ttlMs: 600_000 });
    let failing = true;
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (failing) return Response.json({ error: {} }, { status: 504 });
      const { url } = JSON.parse(String(init?.body)) as { url: string };
      return Response.json({
        content: "я".repeat(url.endsWith("/huge") ? 200_000 : 60_000),
        title: url,
      });
    });
    const read = createDeepSeekFetchClient({ apiKey: "test", cache, fetch });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    // A failure is not kept: the next read asks again.
    await expect(read({ url: "https://example.org/a" })).rejects.toMatchObject({
      code: "AGENT_WEB_FETCH_UNAVAILABLE",
    });
    failing = false;
    const first = await read({ url: "https://example.org/a" });
    await read({ offset: first.nextOffset ?? 0, url: "https://example.org/a" });
    expect(fetch).toHaveBeenCalledTimes(2);

    // Past 10 minutes the page is read again.
    now = 600_001;
    await read({ url: "https://example.org/a" });
    expect(fetch).toHaveBeenCalledTimes(3);

    // 60 000 + 60 000 fit the bound of 150 000; a third page pushes out the oldest, a; b stays.
    await read({ url: "https://example.org/b" });
    await read({ url: "https://example.org/c" });
    await read({ url: "https://example.org/b" });
    expect(fetch).toHaveBeenCalledTimes(5);
    await read({ url: "https://example.org/a" });
    expect(fetch).toHaveBeenCalledTimes(6);

    // A page over the whole bound is not kept.
    await read({ url: "https://example.org/huge" });
    await read({ url: "https://example.org/huge" });
    expect(fetch).toHaveBeenCalledTimes(8);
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
    const pending = createDeepSeekFetchClient({ apiKey: "test", fetch: hanging })({
      abortSignal: cancelled.signal,
      url: "https://example.org/",
    });
    cancelled.abort();
    await expect(pending).rejects.toMatchObject({ code: "AGENT_WEB_FETCH_UNAVAILABLE" });

    await expect(
      createDeepSeekFetchClient({ apiKey: "test", fetch: hanging, timeoutMs: 20 })({
        url: "https://example.org/",
      }),
    ).rejects.toMatchObject({ code: "AGENT_WEB_FETCH_UNAVAILABLE" });
    expect(hanging).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
