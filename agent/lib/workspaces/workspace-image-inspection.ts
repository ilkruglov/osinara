/**
 * Authorized workspace and Telegram images for the model's own eyes.
 *
 * Exports:
 * - `createWorkspaceImageInspector`: reads an authorized image and returns it at the size the model
 *   reads (`model-image.ts`).
 * - `inspectWorkspaceImage`: production inspector.
 * - `workspaceImageModelOutput`: the tool result as the model reads it: where the image comes from
 *   as text, then the image itself.
 *
 * Key construct:
 * - Until 3 December 2026 a separate vision call answered a question about the image in words and
 *   the model answered from that text. On 22 November 2026, asked which meme a sweater came from,
 *   that call named two different memes as fact within a minute, and Mia answered with the second
 *   one as if it were seen. The model is the same, so it now sees the image itself (plan
 *   `docs/plans/2026-12-03-deepseek-vision-docs-web.md`).
 */
import { basename } from "node:path";

import { toolOutput, toolOutputPart, type ToolModelOutput } from "eve/tools";

import { primaryReadsImages } from "../model-registry.js";
import { modelImage } from "../attachments/model-image.js";
import { isAppError } from "../app-error.js";
import { asRecord } from "../json-value.js";
import { ModelFacingError } from "../model-facing-error.js";
import {
  createWorkspaceImageReader,
  unsuitableImageSource,
  workspaceImageReaderDependencies,
  type WorkspaceImageLocation,
  type WorkspaceImageReaderDependencies,
} from "./workspace-image-source.js";
import type { WorkspaceAuthorization } from "./workspace-repository.js";

interface WorkspaceImageInspectorDependencies extends WorkspaceImageReaderDependencies {
  /** The image at the model's size; `model-image.ts` unless a test stands in. */
  modelImage?: typeof modelImage;
  supportsImageInput: boolean;
}

/**
 * Reads the image to inspect at the model's size. A file the reader or the scaling refuses (over
 * 10 MB, not an image it decodes) is an input the model corrects with another file; it reached the
 * model as an operation of unknown outcome, «do not retry» (repeat review, 23 November 2026).
 */
async function readSource(
  dependencies: WorkspaceImageInspectorDependencies,
  read: ReturnType<typeof createWorkspaceImageReader>,
  auth: WorkspaceAuthorization,
  input: WorkspaceImageLocation,
) {
  try {
    const { bytes, mediaType: _mediaType, ...location } = await read(auth, input);
    return { image: await (dependencies.modelImage ?? modelImage)(bytes), ...location };
  } catch (error) {
    // Another image holds the decoder: this file is not at fault, and a repeat in this turn cannot
    // help, the decoder is free only when that work ends (repeat reviews, 4 December 2026).
    if (isAppError(error) && error.code === "AGENT_WORKSPACE_VISION_BUSY") {
      throw new ModelFacingError({
        category: "dependency",
        code: error.code,
        correction: "Скажи человеку, что картинку сейчас не посмотреть, и продолжай без неё.",
        reason: error.message.slice(error.code.length + 2),
        retryable: false,
        sideEffectStatus: "not_started",
      });
    }
    const refusal = unsuitableImageSource(error);
    if (refusal === null) throw error;
    throw new ModelFacingError({
      category: "input",
      code: refusal.code,
      correction:
        "Возьми другой файл: статическое изображение JPEG, PNG, GIF или WebP не больше 10 МБ; или опиши задачу текстом.",
      field:
        "path" in input ? "path" : "attachmentId" in input ? "attachmentId" : "telegramMessageId",
      reason: refusal.reason,
      retryable: true,
      sideEffectStatus: "not_started",
    });
  }
}

export function createWorkspaceImageInspector(dependencies: WorkspaceImageInspectorDependencies) {
  const read = createWorkspaceImageReader(dependencies);
  return async (auth: WorkspaceAuthorization, input: WorkspaceImageLocation) => {
    if (!dependencies.supportsImageInput) {
      await dependencies.authorizeScope(auth, input.scope);
      return {
        code: "AGENT_MODEL_IMAGE_INPUT_UNSUPPORTED",
        message:
          "Подключённая модель не поддерживает изображения. Опишите содержимое изображения текстом",
        supported: false as const,
      };
    }
    return await readSource(dependencies, read, auth, input);
  };
}

export const inspectWorkspaceImage = createWorkspaceImageInspector({
  ...workspaceImageReaderDependencies,
  supportsImageInput: primaryReadsImages,
});

/**
 * Where the image comes from as text, then the image itself; any other result as JSON. Every other
 * field of the result (a wrapper's note) stays in the text.
 */
export function workspaceImageModelOutput(output: unknown): ToolModelOutput {
  const record = asRecord(output);
  const image = asRecord(record?.image);
  if (
    record === null ||
    image === null ||
    typeof image.base64 !== "string" ||
    typeof image.mediaType !== "string"
  ) {
    return toolOutput.json(output);
  }
  const { image: _image, ...rest } = record;
  const path = typeof rest.path === "string" ? rest.path : null;
  return toolOutput.content([
    toolOutputPart.text(JSON.stringify(rest)),
    toolOutputPart.file(image.base64, {
      ...(path === null ? {} : { filename: basename(path) }),
      mediaType: image.mediaType,
    }),
  ]);
}
