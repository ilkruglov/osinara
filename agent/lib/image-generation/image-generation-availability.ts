/**
 * Runtime availability gate for image generation.
 *
 * Exports:
 * - `resolveImageProvider`: the fal.ai client when `FAL_KEY` and `FAL_IMAGE_MODEL` are set, else
 *   null. fal is the only provider (owner's decision, 22 November 2026): when it fails or its
 *   filter refuses, there is no picture, not another provider's. The model is the owner's choice
 *   and has no default («Обязательна»); a name it does not know is a named error, at startup.
 * - `supportsImageGeneration`, `IMAGE_GENERATION_AVAILABLE`: whether the tool exists at all.
 */
import { createFalImageClient } from "./fal-image-client.js";
import {
  falImageSettings,
  imageGenerationGap,
  type ImageGenerationEnvironment,
} from "./image-generation-config.js";
import type { ImageProviderClient } from "./image-provider.js";

export function resolveImageProvider(
  environment: ImageGenerationEnvironment,
): ImageProviderClient | null {
  const settings = falImageSettings(environment);
  return settings === null ? null : createFalImageClient(settings);
}

export function supportsImageGeneration(environment: ImageGenerationEnvironment): boolean {
  return resolveImageProvider(environment) !== null;
}

export const IMAGE_GENERATION_AVAILABLE = supportsImageGeneration(process.env);

// The log names the gap, never the key itself.
const gap = imageGenerationGap(process.env);
if (gap !== null) console.error(JSON.stringify({ code: gap }));
