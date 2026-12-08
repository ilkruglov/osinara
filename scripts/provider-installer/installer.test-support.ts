/**
 * Shared fixtures of the installer orchestration tests.
 *
 * Exports:
 * - `releaseAssets`, `model`: one verified release and one installer-ready model.
 * - `prompts`: answers a fresh sslip.io install with that model and keeps optional features off.
 * - `dependencies`: installer dependencies that succeed unless a test overrides them.
 */
import { createHash } from "node:crypto";

import { vi } from "vitest";

import type {
  InstallerDependencies,
  NormalizedModel,
  PromptAdapter,
  ReleaseAssets,
} from "./contracts.js";

const archive = Buffer.from("immutable release archive");
export const releaseAssets: ReleaseAssets = {
  archive,
  archiveSha256: createHash("sha256").update(archive).digest("hex"),
  version: "1.2.3",
};

export const model: NormalizedModel = {
  contextWindowTokens: 128_000,
  defaultReasoningOption: { effort: "high", type: "effort" },
  displayName: "DeepSeek Reasoner",
  id: "deepseek-reasoner",
  maxOutputTokens: 16_000,
  protocol: "deepseek-responses",
  reasoningOptions: [{ effort: "high", type: "effort" }],
  supportsImageInput: true,
  supportsTools: true,
};

export function prompts(overrides: Partial<PromptAdapter> = {}): PromptAdapter {
  return {
    confirm: vi.fn().mockResolvedValue(false),
    secret: vi.fn().mockResolvedValueOnce("123456:Abc_def-123").mockResolvedValueOnce("model-key"),
    // Optional features: images, Google and Browserless are kept off unless a test says otherwise.
    select: vi
      .fn()
      .mockResolvedValueOnce("sslip-io")
      .mockResolvedValueOnce(model.id)
      .mockResolvedValue("keep"),
    text: vi.fn(),
    ...overrides,
  };
}

export function dependencies(
  overrides: Partial<InstallerDependencies> = {},
): InstallerDependencies {
  return {
    executeInstallation: vi.fn().mockResolvedValue({
      bootstrapCode: "bootstrap_secret-123",
      bootstrapExpiresAt: "2026-08-12T12:15:00.000Z",
      commandUpdatesItself: true,
    }),
    generateSecret: vi.fn((purpose: string) => `secret-${purpose}-abcdefghijklmnopqrstuvwxyz`),
    getTelegramMe: vi.fn().mockResolvedValue({
      ok: true,
      result: { id: 123456, is_bot: true, username: "Osinara_Test_Bot" },
    }),
    listModels: vi.fn().mockResolvedValue([model]),
    now: vi.fn(() => new Date("2026-08-12T12:00:00.000Z")),
    prompts: prompts(),
    publicIpv4Sources: [
      { id: "first", observe: vi.fn().mockResolvedValue("8.8.8.8") },
      { id: "second", observe: vi.fn().mockResolvedValue("8.8.8.8") },
    ],
    resolveIpv4: vi.fn(),
    resolveReleaseAssets: vi.fn().mockResolvedValue(releaseAssets),
    validateModel: vi.fn().mockResolvedValue(undefined),
    validateFalKey: vi.fn().mockResolvedValue(undefined),
    generateEncryptionKey: vi.fn(() => "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="),
    validateGroq: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}
