/**
 * Interactive model configuration command tests.
 *
 * Constructs covered:
 * - `runInteractiveConfigCommand`: selects, smokes, and atomically applies one live provider model.
 * - No apply before successful smoke and explicit optional voice selection.
 */
import { describe, expect, it, vi } from "vitest";

import type { NormalizedModel, PromptAdapter } from "./contracts.js";
import { runInteractiveConfigCommand } from "./config-command.js";

const model: NormalizedModel = {
  contextWindowTokens: 64_000,
  defaultReasoningOption: { type: "none" },
  displayName: "DeepSeek V4 Flash",
  id: "deepseek-v4-flash",
  maxOutputTokens: 8_000,
  protocol: "deepseek-responses",
  reasoningOptions: [{ type: "none" }, { effort: "high", type: "effort" }],
  supportsImageInput: true,
  supportsTools: true,
};

/** The host's config as the old installer wrote it, with optional fields the command never asks about. */
function activeConfig(
  primaryExtras: Record<string, string> = {},
  previous: { fallbackModelId?: string; id?: string } = {},
): Buffer {
  return Buffer.from(
    JSON.stringify({
      agent: {
        models: {
          primary: {
            contextWindowTokens: 1_000_000,
            id: previous.id ?? model.id,
            maxOutputTokens: 128_000,
            ...primaryExtras,
          },
          vision: { supportsImageInput: false },
        },
        transport:
          previous.fallbackModelId === undefined
            ? {
                baseUrl: "https://api.deepseek.com",
                protocol: "openai-chat-completions",
                providerName: "deepseek",
                reasoning: { effort: "high", format: "deepseek", type: "effort" },
              }
            : {
                baseUrl: "https://api.deepseek.com",
                fallbackModelId: previous.fallbackModelId,
                protocol: "deepseek-responses",
                reasoning: { effort: "high" },
              },
      },
      provider: "deepseek",
      schemaVersion: 4,
      voice: { enabled: false },
    }),
  );
}

/** The command passes the config as a function of the active one; evaluates it as the controller does. */
function candidateBytes(apply: ReturnType<typeof vi.fn>, active: Buffer): Buffer {
  const configBytes = vi.mocked(apply).mock.calls[0]?.[0].configBytes as
    Buffer | ((active: Buffer) => Buffer);
  return typeof configBytes === "function" ? configBytes(active) : configBytes;
}

function prompts(): PromptAdapter {
  return {
    confirm: vi.fn().mockResolvedValue(false),
    secret: vi.fn().mockResolvedValue("model-key"),
    select: vi.fn().mockResolvedValueOnce(model.id).mockResolvedValueOnce("effort:high"),
    text: vi.fn(),
  };
}

describe("runInteractiveConfigCommand", () => {
  it("says before applying that a model cannot see pictures and stops on no", async () => {
    const apply = vi.fn();
    const validateModel = vi.fn();
    const promptAdapter = prompts();
    vi.mocked(promptAdapter.confirm).mockResolvedValueOnce(false);

    await expect(
      runInteractiveConfigCommand({
        apply,
        listModels: vi.fn().mockResolvedValue([{ ...model, supportsImageInput: false }]),
        prompts: promptAdapter,
        validateGroq: vi.fn(),
        validateModel,
      }),
    ).rejects.toMatchObject({ code: "OSINARA_CONFIG_MODEL_WITHOUT_IMAGES_DECLINED" });
    expect(promptAdapter.confirm).toHaveBeenCalledWith(
      expect.stringContaining("не видит картинки"),
    );
    expect(validateModel).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it("smokes and applies the exact selected model configuration", async () => {
    const apply = vi.fn().mockResolvedValue({ primaryModelId: model.id, provider: "deepseek" });
    const validateModel = vi.fn();

    await expect(
      runInteractiveConfigCommand({
        apply,
        listModels: vi.fn().mockResolvedValue([model]),
        prompts: prompts(),
        validateGroq: vi.fn(),
        validateModel,
      }),
    ).resolves.toEqual({ primaryModelId: model.id, provider: "deepseek" });

    expect(validateModel).toHaveBeenCalledWith("deepseek", "model-key", model, {
      effort: "high",
      type: "effort",
    });
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({
        groqApiKey: undefined,
        modelApiKey: "model-key",
      }),
    );
    const config = JSON.parse(candidateBytes(apply, activeConfig()).toString("utf8"));
    expect(config).toMatchObject({
      agent: { transport: { protocol: "deepseek-responses", reasoning: { effort: "high" } } },
      provider: "deepseek",
      schemaVersion: 4,
      voice: { enabled: false },
    });
  });

  it("moves a Chat Completions config to Responses and keeps the fields it did not ask about", async () => {
    const apply = vi.fn().mockResolvedValue({ primaryModelId: model.id, provider: "deepseek" });

    await runInteractiveConfigCommand({
      apply,
      listModels: vi.fn().mockResolvedValue([model]),
      prompts: prompts(),
      validateGroq: vi.fn(),
      validateModel: vi.fn(),
    });

    const config = JSON.parse(
      candidateBytes(
        apply,
        activeConfig({ memoryReviewReasoningEffort: "none", personCardReasoningEffort: "high" }),
      ).toString("utf8"),
    );
    expect(config.agent.transport).toEqual({
      baseUrl: "https://api.deepseek.com",
      protocol: "deepseek-responses",
      reasoning: { effort: "high" },
    });
    expect(config.agent.models.primary).toMatchObject({
      memoryReviewReasoningEffort: "none",
      personCardReasoningEffort: "high",
    });
  });

  it("drops a kept effort the new model does not offer even when it offers low", async () => {
    const lowAndHigh = {
      ...model,
      reasoningOptions: [
        { effort: "low" as const, type: "effort" as const },
        { effort: "high" as const, type: "effort" as const },
      ],
    };
    const apply = vi.fn().mockResolvedValue({ primaryModelId: model.id, provider: "deepseek" });

    await runInteractiveConfigCommand({
      apply,
      listModels: vi.fn().mockResolvedValue([lowAndHigh]),
      prompts: prompts(),
      validateGroq: vi.fn(),
      validateModel: vi.fn(),
    });

    const config = JSON.parse(
      candidateBytes(apply, activeConfig({ memoryReviewReasoningEffort: "max" })).toString("utf8"),
    );
    expect(config.agent.models.primary).not.toHaveProperty("memoryReviewReasoningEffort");
  });

  it("adds no background effort the active config did not have", async () => {
    const withLow = {
      ...model,
      reasoningOptions: [
        { type: "none" as const },
        { effort: "low" as const, type: "effort" as const },
        { effort: "high" as const, type: "effort" as const },
      ],
    };
    const apply = vi.fn().mockResolvedValue({ primaryModelId: model.id, provider: "deepseek" });

    await runInteractiveConfigCommand({
      apply,
      listModels: vi.fn().mockResolvedValue([withLow]),
      prompts: prompts(),
      validateGroq: vi.fn(),
      validateModel: vi.fn(),
    });

    const config = JSON.parse(candidateBytes(apply, activeConfig()).toString("utf8"));
    expect(config.agent.models.primary).not.toHaveProperty("memoryReviewReasoningEffort");
    expect(config.agent.models.primary).not.toHaveProperty("personCardReasoningEffort");
  });

  it("drops a kept effort the new model does not offer and the old model's fallback", async () => {
    const apply = vi.fn().mockResolvedValue({ primaryModelId: model.id, provider: "deepseek" });

    await runInteractiveConfigCommand({
      apply,
      listModels: vi.fn().mockResolvedValue([model]),
      prompts: prompts(),
      validateGroq: vi.fn(),
      validateModel: vi.fn(),
    });

    const config = JSON.parse(
      candidateBytes(
        apply,
        activeConfig(
          { memoryReviewReasoningEffort: "low", personCardReasoningEffort: "max" },
          {
            fallbackModelId: "deepseek-old",
            id: "deepseek-old-preview",
          },
        ),
      ).toString("utf8"),
    );
    expect(config.agent.models.primary).not.toHaveProperty("memoryReviewReasoningEffort");
    expect(config.agent.models.primary).not.toHaveProperty("personCardReasoningEffort");
    expect(config.agent.transport).not.toHaveProperty("fallbackModelId");
  });

  it("never applies when the real model smoke fails", async () => {
    const apply = vi.fn();

    await expect(
      runInteractiveConfigCommand({
        apply,
        listModels: vi.fn().mockResolvedValue([model]),
        prompts: prompts(),
        validateGroq: vi.fn(),
        validateModel: vi.fn().mockRejectedValue(new Error("smoke failed")),
      }),
    ).rejects.toThrow("smoke failed");
    expect(apply).not.toHaveBeenCalled();
  });
});
