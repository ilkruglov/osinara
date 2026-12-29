/** Bounded raster decoding for image-editing references, with orientation and without metadata. */
import sharp from "sharp";
import { AppError, isAppError } from "../app-error.js";
import {
  DECODE_TIMEOUT_SECONDS,
  decodeInTurn,
  IMAGE_DECODE_BUSY,
  IMAGE_DECODE_PIXEL_LIMIT,
} from "../attachments/image-decode-queue.js";
import { validateVisionImageBytes } from "../attachments/telegram-vision-attachment.js";
import type { ImageReference } from "./image-generation-client.js";
import { correctableInputError, sourcesBusyError } from "./image-generation-failures.js";
import { IMAGE_SOURCES_MAX } from "./image-source-schema.js";

/** The provider takes the picture as is; this only bounds the upload, not the output. */
const UPLOAD_MAX_SIDE = 1_536;

export function assertReferenceCount(references: readonly ImageReference[]): void {
  if (references.length > IMAGE_SOURCES_MAX) {
    throw new AppError(
      "AGENT_IMAGE_EDITING_INPUT_INVALID",
      `Передайте не больше ${IMAGE_SOURCES_MAX} исходников`,
    );
  }
}

/**
 * JPEG with the longer side bounded to 1536, orientation applied and metadata dropped: four PNG
 * photos serialised as base64 reached 48 MiB of JSON.
 */
export async function prepareUploadReference(
  image: ImageReference,
  index: number,
): Promise<Buffer> {
  try {
    if (image.bytes.byteLength > 10 * 1024 * 1024) throw new Error("Image exceeds byte limit");
    await validateVisionImageBytes(image.bytes);
    return await decodeInTurn((checkDeadline) => decodeReference(image.bytes, checkDeadline));
  } catch (error) {
    // Another picture holds the queue: this source is not at fault, and nothing was sent.
    if (isAppError(error) && error.code === IMAGE_DECODE_BUSY) throw sourcesBusyError();
    // The model can take another source: the first refusal says so, as a replay of it does; a
    // generic «fix the arguments» left a valid call nothing to change. With several sources, which
    // one to replace is the advice itself.
    throw correctableInputError(
      "AGENT_IMAGE_EDITING_INPUT_INVALID",
      `Исходник ${index + 1}: не удалось прочитать, нужен неповреждённый PNG, JPEG или WebP до 10 МБ и 40 мегапикселей`,
      `images[${index}]`,
    );
  }
}

async function decodeReference(bytes: Uint8Array, checkDeadline: () => void): Promise<Buffer> {
  const decoder = sharp(bytes, {
    failOn: "warning",
    limitInputPixels: IMAGE_DECODE_PIXEL_LIMIT,
  });
  const metadata = await decoder.metadata();
  checkDeadline();
  if (
    !metadata.format ||
    !["jpeg", "png", "webp"].includes(metadata.format) ||
    (metadata.pages ?? 1) !== 1
  ) {
    throw new Error("Unsupported static image");
  }
  // Preserve the whole image and its aspect ratio; only the longer side is bounded.
  return await decoder
    .rotate()
    .resize({
      width: UPLOAD_MAX_SIDE,
      height: UPLOAD_MAX_SIDE,
      fit: "inside",
      withoutEnlargement: true,
    })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 92 })
    .timeout({ seconds: DECODE_TIMEOUT_SECONDS })
    .toBuffer();
}
