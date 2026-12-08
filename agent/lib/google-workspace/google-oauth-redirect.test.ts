/**
 * The Google OAuth return address built from the server's public address (plan
 * 2026-12-06-installer-and-commands, second review round).
 *
 * Constructs covered:
 * - `googleOAuthRedirectUri`: one check for the agent and for `osinara features`: HTTPS (or a local
 *   HTTP for tests), the root path, no query, hash or credentials, not even an empty `?` or `#`
 *   that `URL` hides from `search` and `hash`; an unparsable address is the same named error,
 *   never a TypeError.
 */
import { describe, expect, it } from "vitest";

import { googleOAuthRedirectUri } from "./google-workspace-config.js";

describe("googleOAuthRedirectUri", () => {
  it.each(["https://bot.example", "https://bot.example/"])(
    "builds the callback from %s",
    (base) => {
      expect(googleOAuthRedirectUri(base)).toBe("https://bot.example/eve/v1/google-oauth/callback");
    },
  );

  it.each([
    ["no scheme", "bot.example"],
    ["blank", " "],
    ["plain HTTP", "http://bot.example"],
    ["a path", "https://bot.example/custom/"],
    ["a query", "https://bot.example/?a=1"],
    ["an empty query", "https://bot.example/?"],
    ["an empty hash", "https://bot.example/#"],
    ["credentials", "https://demo:secret@bot.example"],
  ])("refuses an address with %s", (_case, base) => {
    expect(() => googleOAuthRedirectUri(base)).toThrow("AGENT_GOOGLE_PUBLIC_URL_INVALID");
  });
});
