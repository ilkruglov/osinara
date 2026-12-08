/**
 * Optional host features (plan 2026-12-06-installer-and-commands).
 *
 * Constructs covered:
 * - `readHostFeatureState`: what is on, read as Compose resolves `.env` (widgets and person cards
 *   default to on), without secret values.
 * - `hostFeatureSettingsChange`: assignments for each feature; the Google encryption key is created
 *   only when absent and survives switching Google off; Browserless also recreates the sandbox pair.
 */
import { describe, expect, it, vi } from "vitest";

import { requireGoogleTokenEncryptionKey } from "../../agent/lib/google-workspace/google-token-crypto.js";
import { readEnvironmentAssignments } from "../model-config/environment.js";
import {
  generateIntegrationTokenEncryptionKey,
  hostFeatureSettingsChange,
  readHostFeatureState,
} from "./host-features.js";

const CONFIG = Buffer.from("{}");
const VALID_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
const BASE = "PUBLIC_BASE_URL='https://bot.example'\n";

function apply(env: string, change: Parameters<typeof hostFeatureSettingsChange>[0]) {
  const generateKey = vi.fn(() => VALID_KEY);
  const settings = hostFeatureSettingsChange(change, generateKey);
  const result = settings.build({ config: CONFIG, env: Buffer.from(env) });
  return { generateKey, result, settings };
}

describe("readHostFeatureState", () => {
  it("reports a fresh install: images, Google and Browserless off, widgets and cards on", () => {
    expect(readHostFeatureState(Buffer.from("MODEL_API_KEY='k'\n"))).toEqual({
      browserless: false,
      google: false,
      googleKey: "missing",
      images: { enabled: false },
      personCards: true,
      widgets: true,
    });
  });

  it("reads each feature as Compose resolves it", () => {
    const env = [
      "FAL_KEY='id:secret'",
      "FAL_IMAGE_MODEL='seedream-5.5'",
      "GOOGLE_OAUTH_CLIENT_ID='client.apps.googleusercontent.com'",
      "GOOGLE_OAUTH_CLIENT_SECRET='secret'",
      `INTEGRATION_TOKEN_ENCRYPTION_KEY='${VALID_KEY}'`,
      "BROWSERLESS_API_KEY='token'",
      "TELEGRAM_WIDGETS_ENABLED='false'",
      "AGENT_PERSON_CARDS_ENABLED='off'",
      "",
    ].join("\n");

    expect(readHostFeatureState(Buffer.from(env))).toEqual({
      browserless: true,
      google: true,
      googleKey: "ok",
      images: { enabled: true, model: "seedream-5.5" },
      personCards: false,
      widgets: false,
    });
  });

  it("counts a fal key without a model as images off", () => {
    expect(readHostFeatureState(Buffer.from("FAL_KEY='id:secret'\n")).images).toEqual({
      enabled: false,
    });
  });
});

describe("readHostFeatureState without echoing secrets", () => {
  it("never shows an unknown image model, which may be a key written in its place", () => {
    const state = readHostFeatureState(
      Buffer.from("FAL_KEY='seedream-5.5'\nFAL_IMAGE_MODEL='id:pretend-secret'\n"),
    );

    expect(state.images).toEqual({ enabled: true, model: null });
    expect(JSON.stringify(state)).not.toContain("pretend-secret");
  });

  it("marks image settings the agent refuses or ignores, with or without a key", () => {
    expect(readHostFeatureState(Buffer.from("FAL_IMAGE_MODEL='seedream-4'\n")).images).toEqual({
      enabled: true,
      model: null,
    });
    expect(
      readHostFeatureState(Buffer.from("FAL_KEY='id:has space'\nFAL_IMAGE_MODEL='seedream-5.5'\n"))
        .images,
    ).toEqual({ enabled: true, model: null });
  });

  it("counts a key of spaces as invalid, as the agent does, not as missing", () => {
    expect(
      readHostFeatureState(Buffer.from("INTEGRATION_TOKEN_ENCRYPTION_KEY=' '\n")).googleKey,
    ).toBe("invalid");
  });

  it("tells a missing Google encryption key from an invalid one", () => {
    expect(
      readHostFeatureState(Buffer.from("INTEGRATION_TOKEN_ENCRYPTION_KEY='invalid'\n")).googleKey,
    ).toBe("invalid");
  });
});

describe("hostFeatureSettingsChange", () => {
  it("writes the fal key and model, and removes both when images are switched off", () => {
    const on = apply("", { images: { key: "id:secret", model: "gpt-image-2.6-flare" } }).result;
    expect(readEnvironmentAssignments(on.env, ["FAL_KEY", "FAL_IMAGE_MODEL"])).toEqual({
      FAL_IMAGE_MODEL: "gpt-image-2.6-flare",
      FAL_KEY: "id:secret",
    });

    const off = apply(on.env.toString(), { images: null }).result;
    expect(readEnvironmentAssignments(off.env, ["FAL_KEY", "FAL_IMAGE_MODEL"])).toEqual({});
    expect(on.config).toBe(CONFIG);
  });

  it("creates the Google encryption key once and keeps it when Google is switched off", () => {
    const first = apply(BASE, { google: { clientId: "id", clientSecret: "secret" } });
    expect(first.generateKey).toHaveBeenCalledOnce();
    expect(
      readEnvironmentAssignments(first.result.env, [
        "GOOGLE_OAUTH_CLIENT_ID",
        "GOOGLE_OAUTH_CLIENT_SECRET",
        "INTEGRATION_TOKEN_ENCRYPTION_KEY",
      ]),
    ).toEqual({
      GOOGLE_OAUTH_CLIENT_ID: "id",
      GOOGLE_OAUTH_CLIENT_SECRET: "secret",
      INTEGRATION_TOKEN_ENCRYPTION_KEY: VALID_KEY,
    });

    const off = apply(first.result.env.toString(), { google: null });
    expect(off.generateKey).not.toHaveBeenCalled();
    expect(
      readEnvironmentAssignments(off.result.env, [
        "GOOGLE_OAUTH_CLIENT_ID",
        "INTEGRATION_TOKEN_ENCRYPTION_KEY",
      ]),
    ).toEqual({ INTEGRATION_TOKEN_ENCRYPTION_KEY: VALID_KEY });

    const again = apply(off.result.env.toString(), {
      google: { clientId: "id2", clientSecret: "secret2" },
    });
    expect(again.generateKey).not.toHaveBeenCalled();
  });

  it("recreates the sandbox pair only for a Browserless change", () => {
    expect(apply("", { browserless: "token" }).settings.services).toEqual([
      "agent",
      "sandbox-runner",
      "sandbox-egress-proxy",
    ]);
    expect(apply("", { widgets: false }).settings.services).toEqual(["agent"]);
  });

  it("writes widgets and person cards as explicit true or false", () => {
    const { result } = apply("", { personCards: false, widgets: true });

    expect(
      readEnvironmentAssignments(result.env, [
        "AGENT_PERSON_CARDS_ENABLED",
        "TELEGRAM_WIDGETS_ENABLED",
      ]),
    ).toEqual({ AGENT_PERSON_CARDS_ENABLED: "false", TELEGRAM_WIDGETS_ENABLED: "true" });
  });

  it("removes the Browserless key when it is switched off", () => {
    const { result } = apply("BROWSERLESS_API_KEY='token'\n", { browserless: null });

    expect(readEnvironmentAssignments(result.env, ["BROWSERLESS_API_KEY"])).toEqual({});
  });

  it("adds the missing encryption key when Google stays on", () => {
    const env = "GOOGLE_OAUTH_CLIENT_ID='id'\nGOOGLE_OAUTH_CLIENT_SECRET='secret'\n";
    const { generateKey, result } = apply(env, {});

    expect(generateKey).toHaveBeenCalledOnce();
    expect(readEnvironmentAssignments(result.env, ["INTEGRATION_TOKEN_ENCRYPTION_KEY"])).toEqual({
      INTEGRATION_TOKEN_ENCRYPTION_KEY: VALID_KEY,
    });
  });

  it("refuses to keep Google on with an invalid encryption key", () => {
    const env = [
      "PUBLIC_BASE_URL='https://bot.example'",
      "GOOGLE_OAUTH_CLIENT_ID='id'",
      "GOOGLE_OAUTH_CLIENT_SECRET='secret'",
      "INTEGRATION_TOKEN_ENCRYPTION_KEY='invalid'",
      "",
    ].join("\n");

    expect(() => apply(env, { google: { clientId: "id2", clientSecret: "secret2" } })).toThrow(
      "OSINARA_FEATURE_GOOGLE_KEY_INVALID",
    );
  });

  it("refuses to switch Google on when the public address in the active file is not usable", () => {
    expect(() =>
      apply("PUBLIC_BASE_URL='bot.example'\n", {
        google: { clientId: "id.apps.googleusercontent.com", clientSecret: "secret" },
      }),
    ).toThrow("OSINARA_FEATURE_PUBLIC_ADDRESS_INVALID");
  });

  it("generates an encryption key the agent's own check accepts", () => {
    expect(requireGoogleTokenEncryptionKey(generateIntegrationTokenEncryptionKey())).toHaveLength(
      32,
    );
  });
});
