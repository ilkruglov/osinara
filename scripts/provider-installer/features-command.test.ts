/**
 * `osinara features` (plan 2026-12-06-installer-and-commands).
 *
 * Constructs covered:
 * - `runFeaturesCommand`: asks with the active state and the public address from `.env`; applies
 *   nothing when nothing changed; applies one host settings change otherwise and answers with the
 *   resulting state, never a secret.
 */
import { describe, expect, it, vi } from "vitest";

import type { HostSettingsChange } from "../model-config/contracts.js";
import type { PromptAdapter } from "./contracts.js";
import { runFeaturesCommand } from "./features-command.js";

const ACTIVE = {
  config: Buffer.from("{}"),
  env: Buffer.from("PUBLIC_BASE_URL='https://1-2-3-4.sslip.io'\nMODEL_API_KEY='k'\n"),
};

function prompts(answers: string[], secrets: string[] = []): PromptAdapter {
  return {
    confirm: vi.fn(),
    secret: vi.fn(async () => secrets.shift() ?? ""),
    select: vi.fn(async () => answers.shift() ?? "keep") as PromptAdapter["select"],
    text: vi.fn(),
  };
}

describe("runFeaturesCommand", () => {
  it("changes nothing when the owner keeps everything", async () => {
    const apply = vi.fn();

    await expect(
      runFeaturesCommand({
        apply,
        prompts: prompts([]),
        readActive: async () => ACTIVE,
        validateFalKey: vi.fn(),
      }),
    ).resolves.toEqual({
      changed: false,
      features: {
        browserless: false,
        google: false,
        googleKey: "missing",
        images: { enabled: false },
        personCards: true,
        widgets: true,
      },
    });
    expect(apply).not.toHaveBeenCalled();
  });

  it("applies one change and answers with the state actually written, without the key", async () => {
    // Another command switched widgets off while this dialog ran: the answer is what was written.
    const written = Buffer.from(
      "PUBLIC_BASE_URL='https://1-2-3-4.sslip.io'\nTELEGRAM_WIDGETS_ENABLED='false'\nBROWSERLESS_API_KEY='browserless-token'\n",
    );
    const apply = vi.fn(async (_change: HostSettingsChange) => ({
      files: { config: ACTIVE.config, env: written },
    }));

    const result = await runFeaturesCommand({
      apply,
      prompts: prompts(["keep", "keep", "enable"], ["browserless-token"]),
      readActive: async () => ACTIVE,
      validateFalKey: vi.fn(),
    });

    expect(apply).toHaveBeenCalledOnce();
    expect(apply.mock.calls[0]?.[0].services).toEqual([
      "agent",
      "sandbox-runner",
      "sandbox-egress-proxy",
    ]);
    expect(result).toMatchObject({
      changed: true,
      features: { browserless: true, widgets: false },
    });
    expect(JSON.stringify(result)).not.toContain("browserless-token");
  });

  it("writes the missing Google encryption key even when the owner keeps everything", async () => {
    const env = Buffer.from(
      "PUBLIC_BASE_URL='https://x.example'\nGOOGLE_OAUTH_CLIENT_ID='id'\nGOOGLE_OAUTH_CLIENT_SECRET='s'\n",
    );
    const apply = vi.fn(async (change: HostSettingsChange) => ({
      files: change.build({ config: ACTIVE.config, env }),
    }));

    const result = await runFeaturesCommand({
      apply,
      prompts: prompts([]),
      readActive: async () => ({ config: ACTIVE.config, env }),
      validateFalKey: vi.fn(),
    });

    expect(apply).toHaveBeenCalledOnce();
    expect(result.features.googleKey).toBe("ok");
  });

  it("works without a public address as long as Google is not being switched on", async () => {
    await expect(
      runFeaturesCommand({
        apply: vi.fn(),
        prompts: prompts([]),
        readActive: async () => ({
          config: ACTIVE.config,
          env: Buffer.from("MODEL_API_KEY='k'\n"),
        }),
        validateFalKey: vi.fn(),
      }),
    ).resolves.toMatchObject({ changed: false });
  });
});
