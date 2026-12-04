/**
 * Images at the size the model reads.
 *
 * Exports:
 * - `MODEL_IMAGE_MAX_SIDE`: the longer side of an image the model gets. DeepSeek scales every image
 *   to about 1 300 × 1 300 px and bills at most 1 024 tokens for it
 *   (api-docs.deepseek.com/guides/vision, 4 December 2026); more pixels only cost bytes.
 * - `modelImage`: an image the model sees, base64 with its type; one such decode at a time in the
 *   process, ended by sharp after 15 s and given up after 20 s (image generation decodes its own
 *   sources and results apart).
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
import { IMAGE_DECODE_PIXEL_LIMIT } from "../image-generation/image-editing-input.js";

export const MODEL_IMAGE_MAX_SIDE = 1_280;

/** The worst file the readers admit decodes in under a second (repeat review, 4 December 2026). */
const DECODE_TIMEOUT_SECONDS = 15;
/**
 * sharp's limit does not reach a decode that runs before its timer (an EXIF turn copies the whole
 * image first) or a decoder that hangs (the limit is checked between tiles). Past this the call
 * is given up and the next image goes on; the abandoned work keeps its memory until it ends.
 */
const DECODE_DEADLINE_MS = 20_000;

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

function decodeTimeout(): AppError {
  return new AppError(
    "AGENT_WORKSPACE_VISION_DECODE_TIMEOUT",
    "Изображение обрабатывалось слишком долго",
  );
}

/** Not this file's fault: the tools say to go on without it, not to take another file. */
function decodeBlocked(): AppError {
  return new AppError(
    "AGENT_WORKSPACE_VISION_BUSY",
    "Изображения сейчас не обрабатываются: предыдущее обрабатывается слишком долго",
  );
}

/**
 * Decodes given up at their deadline and still running. Each holds a thread of the process pool
 * that file reads, DNS and compression share (four by default); while one runs, new images are
 * refused at once rather than taking another (repeat review, 4 December 2026).
 */
let abandoned = 0;

/**
 * The decode, or a timeout refusal once the deadline passes. The decode asks `expired` before it
 * starts: by the monotonic clock, since a busy event loop runs the deadline's timer late and the
 * wall clock may be set (repeat reviews).
 */
function withinDeadline<T>(start: (expired: () => boolean) => Promise<T>): Promise<T> {
  const deadlineAt = performance.now() + DECODE_DEADLINE_MS;
  let givenUp = false;
  const work = start(() => givenUp || performance.now() >= deadlineAt);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      givenUp = true;
      abandoned += 1;
      const release = () => {
        abandoned -= 1;
      };
      void work.then(release, release);
      reject(decodeTimeout());
    }, DECODE_DEADLINE_MS);
  });
  // The race also hears a given-up decode that fails later.
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/**
 * The decode in progress: one image at a time in the process. A PNG at the pixel limit takes about
 * 650 MB to decode, four at once took 2.1 GB, and the ingress drains up to 20 chats at once
 * (repeat review and owner, 4 December 2026). A wait is 0.1–1 s, and only when chats meet.
 */
let decoding: Promise<unknown> = Promise.resolve();

export function modelImage(bytes: Uint8Array): Promise<ModelImage> {
  const run = decoding.then(() => {
    if (abandoned > 0) throw decodeBlocked();
    return withinDeadline((expired) => decodeForModel(bytes, expired));
  });
  // The tail keeps only the end of the run, not its image.
  decoding = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function decodeForModel(bytes: Uint8Array, expired: () => boolean): Promise<ModelImage> {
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
  // Past the deadline while the header was read: no decode starts after it.
  if (expired()) throw decodeTimeout();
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
