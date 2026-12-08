/**
 * Optional feature credentials (plan 2026-12-06-installer-and-commands).
 *
 * Constructs covered:
 * - `validateFalKey`: one free pricing request for the chosen model's endpoint (fal docs,
 *   platform-apis/v1/models/pricing); 401/403 — the key is refused; anything else — not checked.
 * - `requireBrowserlessKey`, `requireGoogleClient`: shape checks only, before anything is written.
 */
import { describe, expect, it, vi } from "vitest";

import {
  requireBrowserlessKey,
  requireGoogleClient,
  validateFalKey,
} from "./feature-credentials.js";

function response(status: number): Response {
  return new Response(JSON.stringify({}), {
    headers: { "content-type": "application/json" },
    status,
  });
}

describe("validateFalKey", () => {
  it("asks the pricing of the chosen model's endpoint with the key", async () => {
    const fetch = vi.fn(async () => response(200));

    await validateFalKey({ fetch, key: "id:secret", model: "seedream-5.5", timeoutMs: 5_000 });

    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://api.fal.ai/v1/models/pricing?endpoint_id=bytedance%2Fseedream%2Fv5.5%2Ftext-to-image",
    );
    expect(new Headers(init.headers).get("authorization")).toBe("Key id:secret");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([401, 403])("names a key fal refuses (%s)", async (status) => {
    await expect(
      validateFalKey({
        fetch: async () => response(status),
        key: "id:secret",
        model: "gpt-image-2.6-flare",
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: "OSINARA_FEATURE_FAL_KEY_REJECTED" });
  });

  it.each([
    ["a server error", async () => response(503)],
    [
      "no answer",
      async () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("says the key was not checked on %s", async (_case, fetch) => {
    await expect(
      validateFalKey({ fetch, key: "id:secret", model: "seedream-5.5", timeoutMs: 5_000 }),
    ).rejects.toMatchObject({ code: "OSINARA_FEATURE_FAL_CHECK_FAILED" });
  });

  it("refuses a key that cannot go into a header before any request", async () => {
    const fetch = vi.fn();

    await expect(
      validateFalKey({ fetch, key: "ключ с пробелом", model: "seedream-5.5", timeoutMs: 5_000 }),
    ).rejects.toMatchObject({ code: "OSINARA_FEATURE_FAL_KEY_INVALID" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("requireBrowserlessKey", () => {
  it("keeps a printable token and refuses an empty or spaced one", () => {
    expect(requireBrowserlessKey("  abcDEF123456  ")).toBe("abcDEF123456");
    expect(() => requireBrowserlessKey("")).toThrow("OSINARA_FEATURE_BROWSERLESS_KEY_INVALID");
    expect(() => requireBrowserlessKey("abc def ghi")).toThrow(
      "OSINARA_FEATURE_BROWSERLESS_KEY_INVALID",
    );
    // Compose reads a backslash before the closing quote as an escape and fails on the whole file.
    expect(() => requireBrowserlessKey("abcdef\\")).toThrow(
      "OSINARA_FEATURE_BROWSERLESS_KEY_INVALID",
    );
  });
});

describe("requireGoogleClient", () => {
  it("takes a web client id and its secret", () => {
    expect(requireGoogleClient(" 123-abc.apps.googleusercontent.com ", " GOCSPX-secret ")).toEqual({
      clientId: "123-abc.apps.googleusercontent.com",
      clientSecret: "GOCSPX-secret",
    });
  });

  it("refuses an id that is not a Google OAuth client id, as when id and secret are swapped", () => {
    expect(() =>
      requireGoogleClient("GOCSPX-secret", "123-abc.apps.googleusercontent.com"),
    ).toThrow("OSINARA_FEATURE_GOOGLE_CLIENT_INVALID");
  });

  it("refuses an empty secret", () => {
    expect(() => requireGoogleClient("123-abc.apps.googleusercontent.com", " ")).toThrow(
      "OSINARA_FEATURE_GOOGLE_CLIENT_INVALID",
    );
  });
});
