/**
 * Optional features dialog (plan 2026-12-06-installer-and-commands).
 *
 * Constructs covered:
 * - `askFeatureChanges`: one question per feature with its current state; only what the owner
 *   changed comes back; "keep" leaves a feature out of the change.
 * - Images: key, model, then the fal check; Google: the return address and the 7-day Testing
 *   warning are in the question, id and secret are shape-checked; Browserless: shape only.
 * - The installer asks only about images, Google and Browserless; widgets and person cards keep
 *   their defaults there.
 */
import { describe, expect, it, vi } from "vitest";

import type { PromptAdapter } from "./contracts.js";
import { askFeatureChanges } from "./features-dialog.js";
import type { HostFeatureState } from "./host-features.js";

const FRESH: HostFeatureState = {
  browserless: false,
  google: false,
  googleKey: "missing",
  images: { enabled: false },
  personCards: true,
  widgets: true,
};
const BASE_URL = "https://1-2-3-4.sslip.io";

function prompts(answers: string[], secrets: string[] = [], texts: string[] = []): PromptAdapter {
  return {
    confirm: vi.fn(),
    secret: vi.fn(async () => secrets.shift() ?? ""),
    select: vi.fn(async () => answers.shift() ?? "keep") as PromptAdapter["select"],
    text: vi.fn(async () => texts.shift() ?? ""),
  };
}

describe("askFeatureChanges", () => {
  it("keeps everything when the owner keeps everything", async () => {
    const adapter = prompts([]);

    await expect(
      askFeatureChanges(FRESH, {
        prompts: adapter,
        publicBaseUrl: BASE_URL,
        scope: "all",
        validateFalKey: vi.fn(),
      }),
    ).resolves.toEqual({});
    expect(vi.mocked(adapter.select).mock.calls.map(([question]) => question)).toEqual([
      "Картинки (fal.ai): выключены",
      expect.stringContaining("Google Workspace: выключен"),
      expect.stringContaining("Browserless (чтение страниц за капчей): выключен"),
      "Виджеты Telegram: включены",
      "Карточки собеседников: включены",
    ]);
  });

  it("enables images with a checked key and model", async () => {
    const validateFalKey = vi.fn();
    const adapter = prompts(["enable", "seedream-5.5"], ["id:secret"]);

    const change = await askFeatureChanges(FRESH, {
      prompts: adapter,
      publicBaseUrl: BASE_URL,
      scope: "installer",
      validateFalKey,
    });

    expect(change).toEqual({ images: { key: "id:secret", model: "seedream-5.5" } });
    expect(validateFalKey).toHaveBeenCalledWith("id:secret", "seedream-5.5");
  });

  it("names the Google return address and the 7-day Testing limit before asking for the client", async () => {
    const adapter = prompts(
      ["keep", "enable"],
      ["GOCSPX-secret"],
      ["123-abc.apps.googleusercontent.com"],
    );

    const change = await askFeatureChanges(FRESH, {
      prompts: adapter,
      publicBaseUrl: BASE_URL,
      scope: "installer",
      validateFalKey: vi.fn(),
    });

    const googleQuestion = vi.mocked(adapter.select).mock.calls[1]?.[0] ?? "";
    expect(googleQuestion).toContain(`${BASE_URL}/eve/v1/google-oauth/callback`);
    expect(googleQuestion).toContain("7 дней");
    expect(change).toEqual({
      google: { clientId: "123-abc.apps.googleusercontent.com", clientSecret: "GOCSPX-secret" },
    });
    expect(vi.mocked(adapter.secret).mock.calls[0]?.[0]).toContain("первое подключение");
  });

  it("switches off what is on and says Browserless cannot be checked in advance", async () => {
    const state: HostFeatureState = {
      browserless: false,
      google: true,
      googleKey: "ok",
      images: { enabled: true, model: "gpt-image-2.6-flare" },
      personCards: true,
      widgets: true,
    };
    const adapter = prompts(["disable", "disable", "enable", "disable", "keep"], ["token123456"]);

    const change = await askFeatureChanges(state, {
      prompts: adapter,
      publicBaseUrl: BASE_URL,
      scope: "all",
      validateFalKey: vi.fn(),
    });

    expect(change).toEqual({
      browserless: "token123456",
      google: null,
      images: null,
      widgets: false,
    });
    expect(vi.mocked(adapter.select).mock.calls[0]?.[0]).toBe(
      "Картинки (fal.ai): включены, модель gpt-image-2.6-flare",
    );
    expect(vi.mocked(adapter.select).mock.calls[2]?.[0]).toContain(
      "перезапустит контейнеры песочницы",
    );
    expect(vi.mocked(adapter.secret).mock.calls[0]?.[0]).toContain("не проверяется заранее");
  });

  it("asks the installer only about images, Google and Browserless", async () => {
    const adapter = prompts([]);

    await askFeatureChanges(FRESH, {
      prompts: adapter,
      publicBaseUrl: BASE_URL,
      scope: "installer",
      validateFalKey: vi.fn(),
    });

    expect(adapter.select).toHaveBeenCalledTimes(3);
  });

  it("stops on a key fal refuses before anything is written", async () => {
    const adapter = prompts(["enable", "seedream-5.5"], ["id:secret"]);

    await expect(
      askFeatureChanges(FRESH, {
        prompts: adapter,
        publicBaseUrl: BASE_URL,
        scope: "all",
        validateFalKey: vi.fn().mockRejectedValue(new Error("OSINARA_FEATURE_FAL_KEY_REJECTED")),
      }),
    ).rejects.toThrow("OSINARA_FEATURE_FAL_KEY_REJECTED");
  });

  it("treats an answer outside the offered values as an error, not as yes", async () => {
    const adapter = prompts(["maybe"]);

    await expect(
      askFeatureChanges(FRESH, {
        prompts: adapter,
        publicBaseUrl: BASE_URL,
        scope: "all",
        validateFalKey: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: "OSINARA_FEATURE_CHOICE_INVALID" });
    expect(adapter.secret).not.toHaveBeenCalled();
  });

  it("refuses to keep an image model the agent does not know", async () => {
    const state: HostFeatureState = { ...FRESH, images: { enabled: true, model: null } };

    await expect(
      askFeatureChanges(state, {
        prompts: prompts(["keep"]),
        publicBaseUrl: BASE_URL,
        scope: "all",
        validateFalKey: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: "OSINARA_FEATURE_FAL_MODEL_UNKNOWN" });
  });

  it("builds the Google return address the way the agent does, for a base ending in a slash", async () => {
    const adapter = prompts([]);

    await askFeatureChanges(FRESH, {
      prompts: adapter,
      publicBaseUrl: `${BASE_URL}/`,
      scope: "installer",
      validateFalKey: vi.fn(),
    });

    expect(vi.mocked(adapter.select).mock.calls[1]?.[0]).toContain(
      `${BASE_URL}/eve/v1/google-oauth/callback;`,
    );
  });

  it("asks about everything without a public address and refuses only to switch Google on", async () => {
    const adapter = prompts(["keep", "enable"]);

    await expect(
      askFeatureChanges(FRESH, {
        prompts: adapter,
        publicBaseUrl: null,
        scope: "all",
        validateFalKey: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: "OSINARA_FEATURE_PUBLIC_ADDRESS_INVALID" });
    expect(adapter.text).not.toHaveBeenCalled();
  });

  it.each([
    ["no scheme", "server.example"],
    ["a path the agent refuses", "https://server.example/custom/"],
    ["credentials", "https://demo:fake-password@server.example"],
  ])(
    "asks about everything with an unusable public address (%s), never prints it, refuses Google",
    async (_case, base) => {
      const adapter = prompts(["keep", "enable"]);

      await expect(
        askFeatureChanges(FRESH, {
          prompts: adapter,
          publicBaseUrl: base,
          scope: "all",
          validateFalKey: vi.fn(),
        }),
      ).rejects.toMatchObject({ code: "OSINARA_FEATURE_PUBLIC_ADDRESS_INVALID" });
      const googleQuestion = String(vi.mocked(adapter.select).mock.calls[1]?.[0]);
      expect(googleQuestion).toContain("PUBLIC_BASE_URL");
      expect(googleQuestion).not.toContain("fake-password");
      expect(googleQuestion).not.toContain("server.example");
    },
  );
});
