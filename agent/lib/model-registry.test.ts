/**
 * LLM provider registry tests.
 *
 * Constructs covered:
 * - `primaryModel`: server-configured protocol-native text route for the Eve agent loop.
 * - `primaryReadsImages`: false when the active provider explicitly lacks image input.
 * - `voiceTranscriptionModel`: explicit Groq Whisper transcription route.
 */
import { describe, expect, it } from "vitest";

import { modelProviderConfig } from "./model-provider-config.js";
import {
  memoryReviewModel,
  personCardModel,
  transportAtEffort,
  primaryModel,
  primaryReadsImages,
  voiceTranscriptionModel,
} from "./model-registry.js";

describe("model registry", () => {
  it("selects the configured protocol-native text model", () => {
    expect(modelProviderConfig.agent.transport.protocol).toBe("deepseek-responses");
    expect(primaryModel.modelId).toBe(modelProviderConfig.agent.models.primary.id);
    // The main transport stays Responses; application web_search has a separate executor.
    expect(primaryModel.provider).toBe("openai.responses");
  });

  it("lets the primary model read images exactly when the config says it does", () => {
    expect(modelProviderConfig.agent.models.vision.supportsImageInput).toBe(false);
    expect(primaryReadsImages).toBe(false);
  });

  it("constructs voice transcription only when both config and credential enable it", () => {
    if (!process.env.GROQ_API_KEY || !modelProviderConfig.voice.enabled) {
      expect(voiceTranscriptionModel).toBeNull();
      return;
    }
    expect(voiceTranscriptionModel?.modelId).toBe(modelProviderConfig.voice.transcriptionModelId);
    expect(voiceTranscriptionModel?.provider).toBe("groq.transcription");
  });

  it("gives a background job its own reasoning effort where the transport has one", () => {
    const responses = {
      baseUrl: "https://api.deepseek.com",
      protocol: "deepseek-responses" as const,
      reasoning: { effort: "high" as const },
    };
    expect(transportAtEffort(responses, "low")).toEqual({
      ...responses,
      reasoning: { effort: "low" },
    });
    expect(transportAtEffort(responses, undefined)).toBe(responses);
    const chat = {
      baseUrl: "https://api.deepseek.com",
      protocol: "openai-chat-completions" as const,
      providerName: "deepseek" as const,
      reasoning: { effort: "high" as const, format: "deepseek" as const, type: "effort" as const },
    };
    expect(transportAtEffort(chat, "low")).toEqual({
      ...chat,
      reasoning: { ...chat.reasoning, effort: "low" },
    });
    expect(transportAtEffort(chat, "none")).toEqual({
      ...chat,
      reasoning: { format: "deepseek", type: "none" },
    });
    const anthropic = {
      baseUrl: "https://api.deepseek.com/anthropic",
      protocol: "anthropic-messages" as const,
    };
    expect(transportAtEffort(anthropic as never, "low")).toBe(anthropic);
  });

  it("reviews with the primary model itself unless an effort is configured", () => {
    expect(modelProviderConfig.agent.models.primary.memoryReviewReasoningEffort).toBeUndefined();
    expect(memoryReviewModel).toBe(primaryModel);
  });

  it("builds person cards with the primary model itself unless an effort is configured", () => {
    expect(modelProviderConfig.agent.models.primary.personCardReasoningEffort).toBeUndefined();
    expect(personCardModel).toBe(primaryModel);
  });
});
