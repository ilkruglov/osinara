/**
 * Image generation settings as plain checks, without the fal.ai client.
 *
 * Exports:
 * - `ImageGenerationEnvironment`: the variables read.
 * - `falImageSettings`: the usable key and the model, or null; an unknown model is a named error.
 * - `imageGenerationGap`: why a half-configured generator is off.
 *
 * Key constructs:
 * - Kept apart from `image-generation-availability.ts` so `osinara features` reads the settings
 *   with the agent's own checks without bundling the fal client into the installer binary (plan
 *   2026-12-06-installer-and-commands).
 */
import { AppError } from "../app-error.js";
import { FAL_IMAGE_MODELS, isFalImageModelId, type FalImageModelId } from "./fal-image-models.js";

export type ImageGenerationEnvironment = Readonly<Record<string, string | undefined>>;

/**
 * A fal key is printable ASCII. A Cyrillic letter or a zero-width character pasted with it makes
 * Node refuse the header before anything is sent, a space makes it not a key: the tool would be
 * offered and fail every call.
 */
function falKey(environment: ImageGenerationEnvironment): string | null {
  const key = environment.FAL_KEY?.trim();
  return key && /^[\x21-\x7e]+$/u.test(key) ? key : null;
}

function falModel(environment: ImageGenerationEnvironment): FalImageModelId | null {
  const name = environment.FAL_IMAGE_MODEL?.trim();
  if (!name) return null;
  // The value is not repeated: a key put here by mistake would land in the startup log.
  if (!isFalImageModelId(name)) {
    throw new AppError(
      "AGENT_IMAGE_GENERATION_CONFIG_INVALID",
      `Неизвестная модель картинок в FAL_IMAGE_MODEL; допустимы ${Object.keys(FAL_IMAGE_MODELS).join(", ")}`,
    );
  }
  return name;
}

/** The key and the model when both are usable, else null; throws on a model the agent does not know. */
export function falImageSettings(
  environment: ImageGenerationEnvironment,
): { readonly apiKey: string; readonly model: FalImageModelId } | null {
  const apiKey = falKey(environment);
  const model = falModel(environment);
  return apiKey === null || model === null ? null : { apiKey, model };
}

/**
 * Why a half-configured generator is off: a key that is set but unusable, a key without a model, a
 * model without a key. Null when it is on or not configured at all. An empty value, as compose
 * leaves an unset variable, is not set.
 */
export function imageGenerationGap(environment: ImageGenerationEnvironment): string | null {
  if (environment.FAL_KEY) {
    if (falKey(environment) === null) return "AGENT_IMAGE_GENERATION_KEY_INVALID";
    return falModel(environment) === null ? "AGENT_IMAGE_GENERATION_MODEL_MISSING" : null;
  }
  return falModel(environment) === null ? null : "AGENT_IMAGE_GENERATION_KEY_MISSING";
}
