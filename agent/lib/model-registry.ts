/**
 * Explicit AI SDK model registry.
 *
 * Exports:
 * - `primaryModel`: configured protocol-native text model for the Eve agent loop.
 * - `primaryReadsImages`: the primary model sees images in its own request.
 * - `deepSeekFiles`: DeepSeek's Files API for documents the model reads in its request, only on the
 *   Responses protocol (plan 2026-12-03, part 2); null on another protocol.
 * - `browserWorkerModel`: the primary model at low reasoning effort for the browser worker, whose
 *   steps are one action each and whose latency is what a person waits through.
 * - `sessionHandoffModel`: the primary model without reasoning for the summary a rotating session
 *   hands to its successor.
 * - `memoryReviewModel`: the primary model at the configured silent-review effort, or the primary
 *   model itself when none is configured.
 * - `personCardModel`: the primary model at the configured person-card effort, or the primary model
 *   itself when none is configured.
 * - `voiceTranscriptionModel`: isolated Groq Whisper route for Telegram voice notes.
 */
import { createGroq } from "@ai-sdk/groq";

import { createDeepSeekFilesClient } from "./deepseek/deepseek-files.js";
import { modelProviderConfig } from "./model-provider-config.js";
import type { ModelProviderConfig } from "./model-provider-config-schema.js";
import { createConfiguredLanguageModel } from "./model-transport.js";

const agentModelApiKey = process.env.MODEL_API_KEY as string;
const groqApiKey = process.env.GROQ_API_KEY;

export const primaryModel = createConfiguredLanguageModel({
  apiKey: agentModelApiKey,
  maxOutputTokens: modelProviderConfig.agent.models.primary.maxOutputTokens,
  modelId: modelProviderConfig.agent.models.primary.id,
  transport: modelProviderConfig.agent.transport,
});
const visionConfig = modelProviderConfig.agent.models.vision;

/**
 * The primary model reads images in its own request: the same DeepSeek model serves text and
 * vision over all three of its protocols (api-docs.deepseek.com/guides/vision, 3 December 2026).
 */
export const primaryReadsImages = visionConfig.supportsImageInput;

/**
 * Documents go to the request by `input_file`, verified on DeepSeek's Responses API only (probe P4,
 * 3 December 2026; plan 2026-12-03, part 2).
 */
export const deepSeekFiles =
  modelProviderConfig.agent.transport.protocol === "deepseek-responses"
    ? createDeepSeekFilesClient({
        apiKey: agentModelApiKey,
        baseUrl: modelProviderConfig.agent.transport.baseUrl,
      })
    : null;

// Voice is an explicit optional capability and never falls back to the agent transport.
export const voiceTranscriptionModel =
  modelProviderConfig.voice.enabled && groqApiKey
    ? createGroq({ apiKey: groqApiKey }).transcription(
        modelProviderConfig.voice.transcriptionModelId,
      )
    : null;

type ReasoningEffort = "none" | "low" | "high" | "max";

/** The primary transport at another reasoning effort where the protocol has such a control. */
function withReasoningEffort(
  transport: ModelProviderConfig["agent"]["transport"],
  effort: ReasoningEffort,
): ModelProviderConfig["agent"]["transport"] {
  if (transport.protocol === "deepseek-responses") return { ...transport, reasoning: { effort } };
  if (transport.protocol === "openai-chat-completions" && transport.reasoning !== null) {
    return {
      ...transport,
      reasoning:
        effort === "none"
          ? { format: "deepseek", type: "none" }
          : { effort, format: "deepseek", type: "effort" },
    };
  }
  return transport;
}

export const browserWorkerModel = createConfiguredLanguageModel({
  apiKey: agentModelApiKey,
  maxOutputTokens: modelProviderConfig.agent.models.primary.maxOutputTokens,
  modelId: modelProviderConfig.agent.models.primary.id,
  transport: withReasoningEffort(modelProviderConfig.agent.transport, "low"),
});

/**
 * The session handoff summary: a person waits for it once per fifty turns. Measured on a 76-entry
 * chat (15 октября 2026): without reasoning 3.7 s and the same three sections as with low effort
 * at 8.4 s, where a thousand reasoning tokens bought nothing visible.
 */
export const sessionHandoffModel = createConfiguredLanguageModel({
  apiKey: agentModelApiKey,
  maxOutputTokens: modelProviderConfig.agent.models.primary.maxOutputTokens,
  modelId: modelProviderConfig.agent.models.primary.id,
  transport: withReasoningEffort(modelProviderConfig.agent.transport, "none"),
});

/** The shared transport at a background job's own effort, or as is when none is configured. */
export function transportAtEffort(
  transport: ModelProviderConfig["agent"]["transport"],
  effort: ReasoningEffort | undefined,
): ModelProviderConfig["agent"]["transport"] {
  return effort === undefined ? transport : withReasoningEffort(transport, effort);
}

const primaryConfig = modelProviderConfig.agent.models.primary;

/** The primary model at a background job's own effort; the primary model itself without one. */
function primaryAtEffort(effort: ReasoningEffort | undefined) {
  return effort === undefined
    ? primaryModel
    : createConfiguredLanguageModel({
        apiKey: agentModelApiKey,
        maxOutputTokens: primaryConfig.maxOutputTokens,
        modelId: primaryConfig.id,
        transport: transportAtEffort(modelProviderConfig.agent.transport, effort),
      });
}

export const memoryReviewModel = primaryAtEffort(primaryConfig.memoryReviewReasoningEffort);
export const personCardModel = primaryAtEffort(primaryConfig.personCardReasoningEffort);
