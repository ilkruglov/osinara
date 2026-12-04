/**
 * Photos the model sees in its own request: tests.
 *
 * Constructs covered:
 * - `turnImageSources`: the current message's photo at the size the model reads, its image
 *   document, and the photo of the message it answers; nothing for text or other files.
 * - `loadTurnImages`: bytes typed by their content at the size the model reads (a side over the
 *   provider's limit failed the whole request; a GIF from Telegram was refused); a photo that could
 *   not be had is named.
 * - `turnMessageContent`: each image follows a line saying whose it is (DeepSeek gets no file name).
 * - `viewEarlierImages`, `unavailableImagesContext`: a missing earlier photo is named as earlier,
 *   and a model that reads no images says so instead of leaving the photo unmentioned.
 */
import { parseTelegramUpdate, type TelegramMessage } from "eve/channels/telegram";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";

import { MODEL_IMAGE_MAX_SIDE } from "./model-image.js";
import {
  TURN_IMAGE_LABELS,
  TURN_IMAGE_UNAVAILABLE_LINES,
  TURN_IMAGE_UNSUPPORTED_LINE,
  loadTurnImages,
  replyImageTarget,
  turnImageSources,
  turnMessageContent,
  unavailableImagesContext,
  viewEarlierImages,
} from "./telegram-turn-images.js";

function picture(width: number, height: number) {
  return sharp({
    create: { background: { b: 0, g: 128, r: 255 }, channels: 3, height, width },
  });
}

const JPEG = new Uint8Array(await picture(4, 3).jpeg().toBuffer());
const PDF = new TextEncoder().encode("%PDF-1.7\n");

const sizes = [
  { file_id: "small", file_unique_id: "u1", height: 90, width: 60 },
  { file_id: "medium", file_unique_id: "u2", height: 1280, width: 853 },
  { file_id: "large", file_unique_id: "u3", height: 2560, width: 1706 },
];

function message(fields: Record<string, unknown>): TelegramMessage {
  const update = parseTelegramUpdate({
    message: {
      chat: { id: 7, type: "private" },
      date: 1_800_000_000,
      from: { first_name: "Женя", id: 7, is_bot: false },
      message_id: 10,
      ...fields,
    },
    update_id: 1,
  });
  if (update?.kind !== "message") throw new Error("fixture is not a message");
  return update.message;
}

describe("turn images", () => {
  it("takes the photo at the size the model reads, not the largest", () => {
    const sources = turnImageSources(message({ caption: "что это?", photo: sizes }), null);

    expect(sources).toEqual([
      { attachment: expect.objectContaining({ fileId: "medium" }), role: "current" },
    ]);
    expect(MODEL_IMAGE_MAX_SIDE).toBe(1_280);
  });

  it("adds the photo of the message the current one answers", () => {
    const current = message({
      reply_to_message: {
        chat: { id: 7, type: "private" },
        date: 1_800_000_000,
        message_id: 9,
        photo: sizes,
      },
      text: "Мия, что на фото?",
    });

    expect(turnImageSources(current, replyImageTarget(current))).toEqual([
      { attachment: expect.objectContaining({ fileId: "medium" }), role: "reply" },
    ]);
  });

  // Review, 4 December 2026: a reply to the series' own earlier photo sent it twice.
  it("leaves out the reply's photo when it already comes as an earlier photo of the series", () => {
    const current = message({
      reply_to_message: {
        chat: { id: 7, type: "private" },
        date: 1_800_000_000,
        message_id: 9,
        photo: sizes,
      },
      text: "Мия, а это?",
    });

    expect(turnImageSources(current, replyImageTarget(current), new Set(["9"]))).toEqual([]);
  });

  it("takes an image sent as a file and nothing for text or a PDF", () => {
    const imageDocument = message({
      document: {
        file_id: "doc",
        file_unique_id: "d",
        file_name: "scan.png",
        mime_type: "image/png",
      },
    });
    const pdf = message({
      document: {
        file_id: "pdf",
        file_unique_id: "p",
        file_name: "a.pdf",
        mime_type: "application/pdf",
      },
    });

    expect(turnImageSources(imageDocument, null)).toEqual([
      { attachment: expect.objectContaining({ fileId: "doc" }), role: "current" },
    ]);
    expect(turnImageSources(pdf, null)).toEqual([]);
    expect(turnImageSources(message({ text: "привет" }), null)).toEqual([]);
  });

  it("sends the turn text alone, or each image after a line saying whose it is", () => {
    expect(turnMessageContent("ход", [])).toBe("ход");
    expect(
      turnMessageContent("ход", [
        { base64: "RUFS", mediaType: "image/png", role: "earlier" },
        { base64: "QUJD", mediaType: "image/jpeg", role: "current" },
        { base64: "UkVQ", mediaType: "image/jpeg", role: "reply" },
      ]),
    ).toEqual([
      { text: "ход", type: "text" },
      { text: TURN_IMAGE_LABELS.earlier, type: "text" },
      { data: "RUFS", filename: "earlier-1.png", mediaType: "image/png", type: "file" },
      { text: TURN_IMAGE_LABELS.current, type: "text" },
      { data: "QUJD", filename: "current-1.jpg", mediaType: "image/jpeg", type: "file" },
      { text: TURN_IMAGE_LABELS.reply, type: "text" },
      { data: "UkVQ", filename: "reply-1.jpg", mediaType: "image/jpeg", type: "file" },
    ]);
  });

  it("tells the model which photo did not come, and nothing when all did", () => {
    expect(unavailableImagesContext({ images: [], unavailable: [] })).toBeNull();
    expect(unavailableImagesContext({ images: [], unavailable: ["current", "reply"] })).toBe(
      [TURN_IMAGE_UNAVAILABLE_LINES.current, TURN_IMAGE_UNAVAILABLE_LINES.reply].join("\n"),
    );
  });

  it("names a missing earlier photo as earlier, not as the current one", async () => {
    const earlier = await viewEarlierImages(["a", "b"], async (location) =>
      location === "a" ? { base64: "RUFS", mediaType: "image/png" } : null,
    );

    expect(earlier).toEqual({
      images: [{ base64: "RUFS", mediaType: "image/png", role: "earlier" }],
      unavailable: ["earlier"],
    });
    expect(unavailableImagesContext(earlier)).toBe(TURN_IMAGE_UNAVAILABLE_LINES.earlier);
  });

  // The photo may be only in the message answered or in the series: one line for any of them.
  it("says the model reads no images when photos came to a model without vision", () => {
    expect(
      unavailableImagesContext({ images: [], unavailable: ["current"], unsupported: true }),
    ).toBe(TURN_IMAGE_UNSUPPORTED_LINE);
  });

  it("scales an image over the provider's side and reads a GIF sent from Telegram", async () => {
    const wide = new Uint8Array(await picture(8193, 2).png().toBuffer());
    const gif = new Uint8Array(await picture(40, 30).gif().toBuffer());
    const download = vi.fn().mockResolvedValueOnce(wide).mockResolvedValueOnce(gif);

    const loaded = await loadTurnImages(
      [
        { attachment: { fileId: "a", kind: "document" }, role: "current" },
        { attachment: { fileId: "b", kind: "document" }, role: "reply" },
      ],
      download,
    );

    expect(loaded.unavailable).toEqual([]);
    const sides = await Promise.all(
      loaded.images.map(async (image) => {
        const meta = await sharp(Buffer.from(image.base64, "base64")).metadata();
        return Math.max(meta.width ?? 0, meta.height ?? 0);
      }),
    );
    expect(sides).toEqual([MODEL_IMAGE_MAX_SIDE, 40]);
  });

  it("types the bytes by content and names a photo it could not have", async () => {
    const download = vi.fn().mockResolvedValueOnce(JPEG).mockResolvedValueOnce(PDF);

    const loaded = await loadTurnImages(
      [
        { attachment: { fileId: "a", kind: "photo" }, role: "current" },
        { attachment: { fileId: "b", kind: "document" }, role: "reply" },
      ],
      download,
    );

    expect(loaded.images).toEqual([
      { base64: expect.any(String), mediaType: "image/jpeg", role: "current" },
    ]);
    expect(loaded.unavailable).toEqual(["reply"]);
  });
});
