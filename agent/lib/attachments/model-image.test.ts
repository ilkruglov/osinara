/**
 * Images at the size the model reads.
 *
 * Constructs covered:
 * - Every image is decoded and encoded anew: a damaged file that passed as is kept passing in new
 *   forms (owner's choice after two review rounds, 4 December 2026).
 * - A larger image is scaled down to the side: a side over DeepSeek's 8 192 px failed the whole
 *   request (review, 4 December 2026); a GIF becomes its first frame.
 * - Bytes no decoder reads are an input the model corrects with another file; so is a file cut
 *   short behind a readable header, which passed as is (repeat review, 4 December 2026).
 * - A JPEG turned by its EXIF orientation reaches the model upright.
 * - A pixel bomb (Lottapixel: a small file claiming tens of thousands of pixels a side) is refused
 *   from its header, before anything is decoded (owner, 4 December 2026).
 */
import zlib from "node:zlib";

import sharp from "sharp";
import { describe, expect, it } from "vitest";

import { isAppError } from "../app-error.js";
import { MODEL_IMAGE_MAX_SIDE, modelImage } from "./model-image.js";

function picture(width: number, height: number, alpha = false) {
  return sharp({
    create: {
      background: alpha ? { alpha: 0.5, b: 0, g: 0, r: 255 } : { b: 0, g: 128, r: 255 },
      channels: alpha ? 4 : 3,
      height,
      width,
    },
  });
}

/** A PNG whose header claims the given size, with almost no pixel data behind it. */
function pixelBomb(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(Buffer.alloc(1_000))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function size(base64: string) {
  const meta = await sharp(Buffer.from(base64, "base64")).metadata();
  return { format: meta.format, height: meta.height, width: meta.width };
}

describe("modelImage", () => {
  // Owner, 4 December 2026, after two review rounds of damaged files passing as is: every image
  // is decoded and encoded anew, a small JPEG included.
  it("encodes even a small JPEG anew, at its size", async () => {
    const bytes = await picture(960, 1280).jpeg().toBuffer();

    const image = await modelImage(bytes);

    expect(image.mediaType).toBe("image/jpeg");
    expect(image.base64).not.toBe(bytes.toString("base64"));
    expect(await size(image.base64)).toEqual({ format: "jpeg", height: 1280, width: 960 });
  });

  it("sends a PNG without its end chunk as a whole new image", async () => {
    const whole = await picture(64, 48).png().toBuffer();
    const withoutEnd = whole.subarray(0, whole.length - 12);

    const image = await modelImage(withoutEnd);

    expect(image.base64).not.toBe(Buffer.from(withoutEnd).toString("base64"));
    expect(
      await sharp(Buffer.from(image.base64, "base64"), { failOn: "error" }).stats(),
    ).toBeTruthy();
  });

  it("scales a side over the provider limit down to the model's side", async () => {
    const bytes = await picture(8193, 2).png().toBuffer();

    const image = await modelImage(bytes);

    expect(await size(image.base64)).toMatchObject({ width: MODEL_IMAGE_MAX_SIDE });
    expect(image.mediaType).toBe("image/jpeg");
  });

  it("keeps transparency as PNG when it scales", async () => {
    const bytes = await picture(2000, 1000, true).png().toBuffer();

    const image = await modelImage(bytes);

    expect(image.mediaType).toBe("image/png");
    expect(await size(image.base64)).toEqual({
      format: "png",
      height: 640,
      width: MODEL_IMAGE_MAX_SIDE,
    });
  });

  it("turns a GIF into its first frame", async () => {
    const bytes = await picture(40, 30).gif().toBuffer();

    const image = await modelImage(bytes);

    // A GIF palette carries transparency, so the frame comes as PNG.
    expect(image.mediaType).toBe("image/png");
    expect(await size(image.base64)).toEqual({ format: "png", height: 30, width: 40 });
  });

  it("refuses a small JPEG cut short behind a readable header", async () => {
    const whole = await sharp(
      Buffer.from(Array.from({ length: 128 * 128 * 3 }, (_, index) => (index * 37) % 256)),
      { raw: { channels: 3, height: 128, width: 128 } },
    )
      .jpeg()
      .toBuffer();

    const error = await modelImage(whole.subarray(0, whole.length >> 1)).catch(
      (caught: unknown) => caught,
    );

    expect(isAppError(error) && error.code).toBe("AGENT_WORKSPACE_VISION_TYPE_UNSUPPORTED");
  });

  it("turns a small JPEG upright by its EXIF orientation", async () => {
    const sideways = await picture(100, 60).jpeg().withMetadata({ orientation: 6 }).toBuffer();

    const image = await modelImage(sideways);

    expect(await size(image.base64)).toMatchObject({ height: 100, width: 60 });
  });

  it("refuses a pixel bomb from its header, as a file too large", async () => {
    for (const bomb of [pixelBomb(64_250, 64_250), pixelBomb(10_000, 10_000)]) {
      const error = await modelImage(bomb).catch((caught: unknown) => caught);

      expect(isAppError(error) && error.code).toBe("AGENT_WORKSPACE_VISION_FILE_TOO_LARGE");
    }
  });

  it("refuses bytes no decoder reads as an unsupported image", async () => {
    const error = await modelImage(new TextEncoder().encode("not an image")).catch(
      (caught: unknown) => caught,
    );

    expect(isAppError(error) && error.code).toBe("AGENT_WORKSPACE_VISION_TYPE_UNSUPPORTED");
  });
});
