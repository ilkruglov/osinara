/**
 * Interactive provider/model reconfiguration workflow.
 *
 * Exports:
 * - `ConfigCommandDependencies`: prompts, live provider adapters, and atomic apply boundary.
 * - `runInteractiveConfigCommand`: selects, smokes, builds, and applies one exact model config.
 *
 * Key constructs:
 * - The command asks for the model, its effort and voice; the background efforts it never asks
 *   about (silent memory review, person cards) are kept from the active config when the new model
 *   offers them, and a fallback model id is kept only for the same model (plan
 *   2026-12-06-installer-and-commands). The active config is read by the controller under its lock.
 */
import type { ModelProviderConfig } from "../../agent/lib/model-provider-config-schema.js";
import {
  buildModelProviderConfig,
  offersEffort,
} from "../../agent/lib/provider-catalog/model-provider-config-builder.js";
import { parseModelProviderConfigBytes } from "../model-config/schema.js";
import type { ApplyModelConfigurationInput } from "../model-config/contracts.js";
import type {
  ListModels,
  ModelProvider,
  NormalizedModel,
  PromptAdapter,
  ReasoningSelection,
  ValidateModel,
} from "./contracts.js";
import { confirmModelWithoutImages, MODEL_PROVIDER, requireCredential } from "./configuration.js";
import { InstallerError } from "./errors.js";
import {
  decodeReasoningSelection,
  encodeReasoningSelection,
  reasoningSelectionLabel,
} from "./reasoning-selection.js";

export interface ConfigCommandDependencies {
  readonly apply: (input: ApplyModelConfigurationInput) => Promise<unknown>;
  readonly listModels: ListModels;
  readonly prompts: PromptAdapter;
  readonly validateGroq: (apiKey: string) => Promise<void>;
  readonly validateModel: ValidateModel;
}

async function selectModel(
  provider: ModelProvider,
  apiKey: string,
  dependencies: ConfigCommandDependencies,
): Promise<NormalizedModel> {
  const models = await dependencies.listModels(provider, apiKey);
  if (models.length === 0) {
    throw new InstallerError(
      "OSINARA_CONFIG_MODEL_CATALOG_EMPTY",
      "Поставщик не вернул доступных моделей с полными обязательными возможностями",
    );
  }
  const id = await dependencies.prompts.select(
    "Выберите модель",
    models.map((candidate) => ({ label: candidate.displayName, value: candidate.id })),
  );
  const model = models.find((candidate) => candidate.id === id);
  if (!model)
    throw new InstallerError(
      "OSINARA_CONFIG_MODEL_SELECTION_INVALID",
      "Выбранная модель отсутствует в актуальном каталоге",
    );
  return model;
}

async function selectReasoning(
  model: NormalizedModel,
  prompts: PromptAdapter,
): Promise<ReasoningSelection | null> {
  if (model.reasoningOptions.length === 0) return null;
  if (model.reasoningOptions.length === 1) return model.reasoningOptions[0] as ReasoningSelection;
  const id = await prompts.select(
    `Выберите reasoning для ${model.displayName}`,
    model.reasoningOptions.map((option) => ({
      label: reasoningSelectionLabel(option),
      value: encodeReasoningSelection(option),
    })),
  );
  const selected = decodeReasoningSelection(id);
  if (!model.reasoningOptions.some((option) => encodeReasoningSelection(option) === id)) {
    throw new InstallerError(
      "OSINARA_CONFIG_REASONING_SELECTION_INVALID",
      "Выбранный reasoning недоступен для этой модели",
    );
  }
  return selected;
}

function keepUnaskedFields(
  candidate: ModelProviderConfig,
  activeBytes: Buffer,
  model: NormalizedModel,
): ModelProviderConfig {
  const active = parseModelProviderConfigBytes(activeBytes);
  const kept = active.agent.models.primary;
  const primary = { ...candidate.agent.models.primary };
  // The installer's default (low for the review) is for new installs only: the command neither adds
  // nor changes a background effort, it only drops one the new model cannot run.
  for (const field of ["memoryReviewReasoningEffort", "personCardReasoningEffort"] as const) {
    const effort = kept[field];
    if (effort !== undefined && offersEffort(model, effort)) primary[field] = effort;
    else delete primary[field];
  }
  const activeTransport = active.agent.transport;
  const fallbackModelId =
    activeTransport.protocol === "deepseek-responses" &&
    kept.id === candidate.agent.models.primary.id
      ? activeTransport.fallbackModelId
      : undefined;
  const transport =
    fallbackModelId !== undefined && candidate.agent.transport.protocol === "deepseek-responses"
      ? { ...candidate.agent.transport, fallbackModelId }
      : candidate.agent.transport;
  return {
    ...candidate,
    agent: { ...candidate.agent, models: { ...candidate.agent.models, primary }, transport },
  };
}

export async function runInteractiveConfigCommand(
  dependencies: ConfigCommandDependencies,
): Promise<unknown> {
  const provider = MODEL_PROVIDER;
  const modelApiKey = requireCredential(
    await dependencies.prompts.secret("Введите API-ключ выбранного поставщика модели"),
    "API-ключ модели",
  );
  const model = await selectModel(provider, modelApiKey, dependencies);
  await confirmModelWithoutImages(
    model,
    dependencies.prompts,
    "OSINARA_CONFIG_MODEL_WITHOUT_IMAGES_DECLINED",
  );
  const reasoning = await selectReasoning(model, dependencies.prompts);
  await dependencies.validateModel(provider, modelApiKey, model, reasoning);
  const voiceEnabled = await dependencies.prompts.confirm(
    "Включить расшифровку голосовых сообщений через Groq?",
  );
  const groqApiKey = voiceEnabled
    ? requireCredential(await dependencies.prompts.secret("Введите Groq API key"), "Groq API key")
    : undefined;
  if (groqApiKey !== undefined) await dependencies.validateGroq(groqApiKey);
  const config = buildModelProviderConfig(
    provider,
    {
      ...model,
      reasoningOptions: [...model.reasoningOptions],
    },
    reasoning,
    voiceEnabled,
  );
  return await dependencies.apply({
    configBytes: (active) =>
      Buffer.from(`${JSON.stringify(keepUnaskedFields(config, active, model), null, 2)}\n`, "utf8"),
    groqApiKey,
    modelApiKey,
  });
}
