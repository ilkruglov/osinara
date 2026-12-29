/**
 * Images at the size the model reads.
 *
 * Exports:
 * - `MODEL_IMAGE_MAX_SIDE`: the longer side of an image the model gets. DeepSeek scales every image
 *   to about 1 300 × 1 300 px and bills at most 1 024 tokens for it
 *   (api-docs.deepseek.com/guides/vision, 4 December 2026); more pixels only cost bytes.
 * - `modelImage`: an image the model sees, base64 with its type, decoded in the one queue of the
 *   process (`image-decode-queue.ts`).
 *
 * Key constructs:
 * - A side over 8 192 px failed the whole request, and the image stayed in the session (review,
 *   4 December 2026). Every image the model sees is scaled to the side here, wherever it comes
 *   from: a Telegram photo or file, a workspace file, a browser screenshot.
 * - A pixel bomb (Lottapixel: a small file whose header claims tens of thousands of pixels a side)
 *   is refused from its header; nothing is decoded past the limit image generation already keeps
 *   (owner, 4 December 2026).
 * - Every image is decoded and encoded anew, upright by its EXIF: two review rounds found damaged
 *   files that a pass "as is" let through (cut short, without the PNG end, a broken APNG frame),
 *   and the owner chose to drop that pass (4 December 2026).
 */
import sharp from "sharp";

import { AppError } from "../app-error.js";
import {
  DECODE_TIMEOUT_SECONDS,
  decodeInTurn,
  decodeTimeout,
  IMAGE_DECODE_PIXEL_LIMIT,
} from "./image-decode-queue.js";

export const MODEL_IMAGE_MAX_SIDE = 1_280;

/** The formats the model's image is decoded from; a GIF gives its first frame. */
const DECODED_FORMATS: ReadonlySet<string> = new Set(["gif", "jpeg", "png", "webp"]);

export interface ModelImage {
  base64: string;
  mediaType: string;
}

function unsupported(): AppError {
  return new AppError(
    "AGENT_WORKSPACE_VISION_TYPE_UNSUPPORTED",
    "Изображение не читается: нужен JPEG, PNG, GIF или WebP",
  );
}

function tooManyPixels(): AppError {
  return new AppError(
    "AGENT_WORKSPACE_VISION_FILE_TOO_LARGE",
    "Изображение больше 40 млн пикселей",
  );
}

export function modelImage(bytes: Uint8Array): Promise<ModelImage> {
  return decodeInTurn((checkDeadline) => decodeForModel(bytes, checkDeadline));
}

async function decodeForModel(bytes: Uint8Array, checkDeadline: () => void): Promise<ModelImage> {
  // The first frame of an animation; `animated: false` is sharp's default, named for the reader.
  const image = sharp(bytes, {
    animated: false,
    failOn: "error",
    limitInputPixels: IMAGE_DECODE_PIXEL_LIMIT,
  });
  // A pixel bomb is refused here, from its header: sharp checks the limit before decoding.
  const meta = await image.metadata().catch((error: unknown) => {
    throw error instanceof Error && error.message.includes("pixel limit")
      ? tooManyPixels()
      : unsupported();
  });
  checkDeadline();
  if (!DECODED_FORMATS.has(meta.format ?? "")) throw unsupported();
  try {
    const resized = image
      .rotate()
      .resize({
        fit: "inside",
        height: MODEL_IMAGE_MAX_SIDE,
        width: MODEL_IMAGE_MAX_SIDE,
        withoutEnlargement: true,
      })
      // One decode at a time: a hung one would hold every chat's images (repeat review, owner).
      .timeout({ seconds: DECODE_TIMEOUT_SECONDS });
    const encoded = meta.hasAlpha
      ? { buffer: await resized.png().toBuffer(), mediaType: "image/png" }
      : { buffer: await resized.jpeg({ quality: 85 }).toBuffer(), mediaType: "image/jpeg" };
    return { base64: encoded.buffer.toString("base64"), mediaType: encoded.mediaType };
  } catch (error) {
    // sharp ends its time limit with «timeout: N% complete».
    throw error instanceof Error && error.message.startsWith("timeout")
      ? decodeTimeout()
      : unsupported();
  }
}
