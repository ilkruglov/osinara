/**
 * Optional host features: what is on, and one change as `.env` assignments.
 *
 * Exports:
 * - `HostFeatureState`: images (fal.ai and its model), Google Workspace, Browserless, Telegram
 *   widgets, person cards, without secret values.
 * - `HostFeatureChange`: the features a dialog changed; an absent field stays as it is.
 * - `readHostFeatureState`: the state as Compose resolves `.env` for the agent.
 * - `hostFeatureSettingsChange`: one host settings change and the services that activate it.
 * - `generateIntegrationTokenEncryptionKey`: 32 random bytes in canonical base64 (Google tokens).
 *
 * Key constructs:
 * - Variables and defaults are the ones `compose.production.yaml` passes: widgets and person cards
 *   are on unless switched off (`${X:-true}`); images need both the fal key and the model.
 * - The Google encryption key protects stored tokens: it is created once, when absent, and never
 *   replaced or removed, so switching Google off and on keeps existing connections readable. While
 *   Google is on, a missing key is created with any change and an invalid one is refused (review
 *   of plan 2026-12-06-installer-and-commands).
 * - What is on is decided by the agent's own checks (`falImageSettings`, `imageGenerationGap`,
 *   `supportsGoogleWorkspace`, `requireGoogleTokenEncryptionKey`), so the
 *   command and the agent cannot disagree (owner's decision after the second review round).
 *   Image settings the agent refuses (an unknown model, even without a key, stops it at start) or
 *   ignores (an unusable key) are "on, model unknown": the owner can only change or remove them.
 *   An unknown model is never shown: a key written in its place would reach the terminal.
 * - Browserless is read by `sandbox-runner` and `sandbox-egress-proxy`, not by the agent.
 */
import { randomBytes } from "node:crypto";

import { requireGoogleTokenEncryptionKey } from "../../agent/lib/google-workspace/google-token-crypto.js";
import { supportsGoogleWorkspace } from "../../agent/lib/google-workspace/google-workspace-availability.js";
import { googleOAuthRedirectUri } from "../../agent/lib/google-workspace/google-workspace-config.js";
import {
  falImageSettings,
  imageGenerationGap,
} from "../../agent/lib/image-generation/image-generation-config.js";
import type { FalImageModelId } from "../../agent/lib/image-generation/fal-image-models.js";
import { personCardsEnabled } from "../../agent/lib/person-cards/person-card-config.js";
import type { HostService, HostSettingsChange } from "../model-config/contracts.js";
import {
  readEnvironmentAssignments,
  setEnvironmentAssignments,
} from "../model-config/environment.js";
import { InstallerError } from "./errors.ts";

const FEATURE_VARIABLES = [
  "AGENT_PERSON_CARDS_ENABLED",
  "PUBLIC_BASE_URL",
  "BROWSERLESS_API_KEY",
  "FAL_IMAGE_MODEL",
  "FAL_KEY",
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "INTEGRATION_TOKEN_ENCRYPTION_KEY",
  "TELEGRAM_WIDGETS_ENABLED",
] as const;

export interface HostFeatureState {
  readonly browserless: boolean;
  readonly google: boolean;
  /** Google needs a valid key; a missing one is created with the next change while Google is on. */
  readonly googleKey: "invalid" | "missing" | "ok";
  readonly images:
    | { readonly enabled: false }
    | { readonly enabled: true; readonly model: FalImageModelId | null };
  readonly personCards: boolean;
  readonly widgets: boolean;
}

export interface HostFeatureChange {
  readonly browserless?: string | null;
  readonly google?: { readonly clientId: string; readonly clientSecret: string } | null;
  readonly images?: { readonly key: string; readonly model: FalImageModelId } | null;
  readonly personCards?: boolean;
  readonly widgets?: boolean;
}

function present(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

/** As the agent reads the key: only an absent or empty value is missing, anything else is checked. */
function encryptionKeyState(value: string | undefined): HostFeatureState["googleKey"] {
  if (value === undefined || value === "") return "missing";
  try {
    requireGoogleTokenEncryptionKey(value);
    return "ok";
  } catch {
    return "invalid";
  }
}

function imagesState(values: Readonly<Record<string, string>>): HostFeatureState["images"] {
  try {
    const settings = falImageSettings(values);
    if (settings !== null) return { enabled: true, model: settings.model };
    // A key the agent cannot use leaves the tool off silently: shown so the owner can fix it.
    return imageGenerationGap(values) === "AGENT_IMAGE_GENERATION_KEY_INVALID"
      ? { enabled: true, model: null }
      : { enabled: false };
  } catch {
    // An unknown model stops the agent at start, with or without a key.
    return { enabled: true, model: null };
  }
}

export function readHostFeatureState(env: Buffer): HostFeatureState {
  const values = readEnvironmentAssignments(env, FEATURE_VARIABLES);
  const widgets = present(values.TELEGRAM_WIDGETS_ENABLED)
    ? values.TELEGRAM_WIDGETS_ENABLED
    : "true";
  return {
    browserless: present(values.BROWSERLESS_API_KEY),
    google: supportsGoogleWorkspace(values),
    googleKey: encryptionKeyState(values.INTEGRATION_TOKEN_ENCRYPTION_KEY),
    images: imagesState(values),
    personCards: personCardsEnabled(values),
    widgets: widgets === "true",
  };
}

export function generateIntegrationTokenEncryptionKey(): string {
  return randomBytes(32).toString("base64");
}

function assignments(
  change: HostFeatureChange,
  activeEnv: Buffer,
  generateKey: () => string,
): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  if (change.images !== undefined) {
    result.FAL_KEY = change.images?.key ?? null;
    result.FAL_IMAGE_MODEL = change.images?.model ?? null;
  }
  if (change.google !== undefined) {
    result.GOOGLE_OAUTH_CLIENT_ID = change.google?.clientId ?? null;
    result.GOOGLE_OAUTH_CLIENT_SECRET = change.google?.clientSecret ?? null;
  }
  const active = readEnvironmentAssignments(activeEnv, FEATURE_VARIABLES);
  if (change.google) {
    // Read again under the lock: the address may have changed since the dialog showed it.
    try {
      googleOAuthRedirectUri(active.PUBLIC_BASE_URL ?? "");
    } catch {
      throw new InstallerError(
        "OSINARA_FEATURE_PUBLIC_ADDRESS_INVALID",
        "Адрес Мии (PUBLIC_BASE_URL) в /opt/osinara/.env негодный или отсутствует, а по нему строится адрес возврата Google; проверьте установку через osinara doctor",
      );
    }
  }
  const googleStaysOn =
    change.google === undefined ? supportsGoogleWorkspace(active) : change.google !== null;
  if (googleStaysOn) {
    const key = encryptionKeyState(active.INTEGRATION_TOKEN_ENCRYPTION_KEY);
    if (key === "missing") result.INTEGRATION_TOKEN_ENCRYPTION_KEY = generateKey();
    if (key === "invalid") {
      throw new InstallerError(
        "OSINARA_FEATURE_GOOGLE_KEY_INVALID",
        "INTEGRATION_TOKEN_ENCRYPTION_KEY в /opt/osinara/.env негодный (нужны 32 байта в base64). Им могли зашифровать подключения Google, поэтому сама команда его не меняет; если подключений ещё не было, удалите строку и повторите",
      );
    }
  }
  if (change.browserless !== undefined) result.BROWSERLESS_API_KEY = change.browserless;
  if (change.widgets !== undefined) result.TELEGRAM_WIDGETS_ENABLED = String(change.widgets);
  if (change.personCards !== undefined) {
    result.AGENT_PERSON_CARDS_ENABLED = String(change.personCards);
  }
  return result;
}

export function hostFeatureSettingsChange(
  change: HostFeatureChange,
  generateKey: () => string = generateIntegrationTokenEncryptionKey,
): HostSettingsChange {
  const services: HostService[] = ["agent"];
  if (change.browserless !== undefined) services.push("sandbox-runner", "sandbox-egress-proxy");
  return {
    build: ({ config, env }) => ({
      config,
      env: setEnvironmentAssignments(env, assignments(change, env, generateKey)),
    }),
    services,
  };
}
