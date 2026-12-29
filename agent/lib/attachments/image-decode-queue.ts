/**
 * The one queue every image people send is decoded in.
 *
 * Exports:
 * - `IMAGE_DECODE_PIXEL_LIMIT`: the most pixels any picture is decoded at; past it, a decode bomb.
 * - `DECODE_TIMEOUT_SECONDS`: the limit each decode sets on sharp itself.
 * - `decodeInTurn`: runs one decode at a time in the process and gives it up after 20 s. The decode
 *   gets `checkDeadline`, to call after reading a header: past the deadline it throws, and the
 *   pixels are never decoded.
 * - `decodeTimeout`, `IMAGE_DECODE_BUSY`: the refusal of a decode that took too long, and the code
 *   of one that never started because a given-up decode still runs.
 *
 * Key construct:
 * - The pixel limit stops a large bomb by its header, not a file just under it: 302 KB took 370 MB
 *   to decode, four at once 1.5 GB on a host of 3 GB (measured 29 December 2026). So what the model
 *   sees (`model-image.ts`) and the sources of a picture (`image-editing-input.ts`) take turns.
 */
import { AppError } from "../app-error.js";

/** The most pixels any picture is decoded at, a reference or a result: past it, a decode bomb. */
export const IMAGE_DECODE_PIXEL_LIMIT = 40_000_000;
export const IMAGE_DECODE_BUSY = "AGENT_WORKSPACE_VISION_BUSY";

/** The worst file the readers admit decodes in under a second (repeat review, 4 December 2026). */
export const DECODE_TIMEOUT_SECONDS = 15;
/**
 * sharp's limit does not reach a decode that runs before its timer (an EXIF turn copies the whole
 * image first) or a decoder that hangs (the limit is checked between tiles). Past this the call
 * is given up; the abandoned work keeps its memory until it ends.
 */
const DECODE_DEADLINE_MS = 20_000;

export function decodeTimeout(): AppError {
  return new AppError(
    "AGENT_WORKSPACE_VISION_DECODE_TIMEOUT",
    "Изображение обрабатывалось слишком долго",
  );
}

/** Not this file's fault: the tools say to go on without it, not to take another file. */
function decodeBlocked(): AppError {
  return new AppError(
    IMAGE_DECODE_BUSY,
    "Изображения сейчас не обрабатываются: предыдущее обрабатывается слишком долго",
  );
}

/**
 * A decode given up at its deadline still runs. It holds a thread of the process pool that file
 * reads, DNS and compression share (four by default); meanwhile new images are refused at once
 * rather than taking another (repeat review, 4 December 2026).
 */
let abandoned = false;

/**
 * The decode, or a timeout refusal once the deadline passes. `checkDeadline` goes by the monotonic
 * clock, since a busy event loop runs the deadline's timer late and the wall clock may be set
 * (repeat reviews).
 */
function withinDeadline<T>(decode: (checkDeadline: () => void) => Promise<T>): Promise<T> {
  const deadlineAt = performance.now() + DECODE_DEADLINE_MS;
  let givenUp = false;
  const work = decode(() => {
    if (givenUp || performance.now() >= deadlineAt) throw decodeTimeout();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      givenUp = true;
      abandoned = true;
      const release = () => {
        abandoned = false;
      };
      void work.then(release, release);
      // Until it ends, no picture opens: the only trace of a decoder that never does.
      console.error(JSON.stringify({ code: "AGENT_IMAGE_DECODE_GIVEN_UP" }));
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

export function decodeInTurn<T>(decode: (checkDeadline: () => void) => Promise<T>): Promise<T> {
  const run = decoding.then(() => {
    if (abandoned) throw decodeBlocked();
    return withinDeadline(decode);
  });
  // The tail keeps only the end of the run, not its image.
  decoding = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
