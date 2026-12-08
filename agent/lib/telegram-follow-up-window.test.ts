/**
 * Follow-up window shape and the ingress voice check (plan 2026-12-08-product-fixes).
 *
 * Constructs covered:
 * - `createVoiceFollowUpCheck`: only a family group in mode `all` asks the window, with the
 *   message's date, its topic and its sender, and no journal sequence yet.
 */
import type { TelegramMessage } from "eve/channels/telegram";
import { describe, expect, it, vi } from "vitest";

import { createVoiceFollowUpCheck } from "./telegram-follow-up-window.js";

function voice(): TelegramMessage {
  return {
    attachments: [],
    caption: "",
    chat: { id: "-1001", title: "Семья", type: "supergroup" },
    from: { firstName: "Анна", id: "101", isBot: false, username: "anna" },
    messageId: "77",
    raw: { date: 1_700_000_000, voice: { file_id: "voice-file-1" } },
    text: "",
  };
}

function check(type: "external" | "family_private", messageMode: "addressed_only" | "all") {
  const window = { answeredRecently: vi.fn().mockResolvedValue(true) };
  const groups = {
    findGroup: vi.fn().mockResolvedValue({
      familyId: "family-1",
      groupId: "group-1",
      messageMode,
      telegramChatId: "-1001",
      toolAllowlist: [],
      type,
    }),
  };
  return { run: createVoiceFollowUpCheck({ botUsername: "osinara_bot", groups, window }), window };
}

describe("createVoiceFollowUpCheck", () => {
  it("asks the window for a family group whose mode continues a conversation", async () => {
    const { run, window } = check("family_private", "all");

    await expect(run(voice())).resolves.toBe(true);
    expect(window.answeredRecently).toHaveBeenCalledWith({
      at: new Date(1_700_000_000_000),
      beforeSequence: null,
      groupId: "group-1",
      messageThreadId: null,
      telegramUserId: "101",
    });
  });

  it.each([
    ["an external group", "external", "all"],
    ["the addressed-only mode", "family_private", "addressed_only"],
  ] as const)("never asks for %s", async (_case, type, mode) => {
    const { run, window } = check(type, mode);

    await expect(run(voice())).resolves.toBe(false);
    expect(window.answeredRecently).not.toHaveBeenCalled();
  });

  it("treats a failed check as no follow-up, so the voice is still journaled", async () => {
    const window = { answeredRecently: vi.fn().mockRejectedValue(new Error("db down")) };
    const groups = {
      findGroup: vi.fn().mockResolvedValue({
        familyId: "family-1",
        groupId: "group-1",
        messageMode: "all",
        telegramChatId: "-1001",
        toolAllowlist: [],
        type: "family_private",
      }),
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = createVoiceFollowUpCheck({ botUsername: "osinara_bot", groups, window });

    await expect(run(voice())).resolves.toBe(false);
    expect(String(logged.mock.calls[0]?.[0])).toContain("AGENT_TELEGRAM_FOLLOW_UP_CHECK_FAILED");
  });

  it("does not let a voice captioned with a command reach transcription", async () => {
    const { run, window } = check("family_private", "all");

    await expect(run({ ...voice(), caption: "/stats" })).resolves.toBe(false);
    expect(window.answeredRecently).not.toHaveBeenCalled();
  });
});
