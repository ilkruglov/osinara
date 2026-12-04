/**
 * Photos the model sees in its own request (plan `docs/plans/2026-12-03-deepseek-vision-docs-web.md`).
 *
 * Exports:
 * - `turnImageSources`: the photo or image document of the current message and of the message it
 *   answers, as Telegram attachments; a photo at the Telegram size nearest the model's side.
 * - `replyImageTarget`: the reply target of a private message, bound to the same chat.
 * - `loadTurnImages`: downloads them at the size the model reads (`model-image.ts`); an image that
 *   could not be had is named, never silently dropped.
 * - `viewEarlierImages`: the earlier photos of the current series (an album) through the workspace
 *   image reader.
 * - `turnMessageContent`: the turn text with each image after a line saying whose it is: DeepSeek
 *   gets no file name, and two photos were otherwise told apart only by their order.
 * - `unavailableImagesContext`: a context line for photos that did not come, or that the
 *   configured model cannot see.
 * - `TURN_IMAGE_LABELS`, `TURN_IMAGE_UNAVAILABLE_LINES`, `TURN_IMAGE_UNSUPPORTED_LINE`,
 *   `TURN_IMAGE_IN_ANSWER_LINE`: the lines the model reads; tests compare with them, not with their
 *   wording (project rule).
 *
 * Key construct:
 * - Until 3 December 2026 a separate vision call described a photo in words and the model answered
 *   from that text; on 22 November that text gave a guess about a meme as a fact.
 */
import type { UserContent } from "ai";
import type { TelegramAttachment, TelegramMessage } from "eve/channels/telegram";

import { isAppError } from "../app-error.js";
import { asRecord } from "../json-value.js";
import { classifyTelegramInboundMedia } from "../telegram-message-policy.js";
import { parseQueuedTelegramUpdate } from "../telegram-queued-update.js";
import { MODEL_IMAGE_MAX_SIDE, modelImage } from "./model-image.js";

/** The current message, the message it answers, an earlier message of its series (an album). */
export type TurnImageRole = "current" | "earlier" | "reply";

export interface TurnImageSource {
  attachment: TelegramAttachment;
  role: TurnImageRole;
}

export interface TurnImage {
  base64: string;
  /** JPEG, PNG or WebP at the model's side (`model-image.ts`). */
  mediaType: string;
  role: TurnImageRole;
}

export interface TurnImages {
  images: TurnImage[];
  unavailable: TurnImageRole[];
  /** The turn has photos, and the configured model reads no images. */
  unsupported?: boolean;
  /** The turn answers Mia's pending question: Eve sends its caption alone, the photos stay out. */
  inAnswer?: boolean;
}

interface PhotoSize {
  fileId: string;
  fileUniqueId?: string;
  longerSide: number;
  size?: number;
}

function photoSize(value: unknown): PhotoSize | null {
  const size = asRecord(value);
  if (size === null || typeof size.file_id !== "string" || size.file_id.length === 0) return null;
  if (typeof size.width !== "number" || typeof size.height !== "number") return null;
  return {
    fileId: size.file_id,
    ...(typeof size.file_unique_id === "string" ? { fileUniqueId: size.file_unique_id } : {}),
    longerSide: Math.max(size.width, size.height),
    ...(typeof size.file_size === "number" ? { size: size.file_size } : {}),
  };
}

/** The largest size whose longer side fits; the smallest one when none does. */
function photoAtModelSize(message: TelegramMessage): TelegramAttachment | null {
  const raw = message.raw.photo;
  if (!Array.isArray(raw)) return null;
  const sizes = raw.map(photoSize).filter((size): size is PhotoSize => size !== null);
  if (sizes.length === 0) return null;
  const fitting = sizes.filter((size) => size.longerSide <= MODEL_IMAGE_MAX_SIDE);
  const chosen =
    fitting.length > 0
      ? fitting.reduce((best, size) => (size.longerSide > best.longerSide ? size : best))
      : sizes.reduce((best, size) => (size.longerSide < best.longerSide ? size : best));
  return {
    fileId: chosen.fileId,
    ...(chosen.fileUniqueId === undefined ? {} : { fileUniqueId: chosen.fileUniqueId }),
    kind: "photo",
    mediaType: "image/jpeg",
    ...(chosen.size === undefined ? {} : { size: chosen.size }),
  };
}

function imageAttachment(message: TelegramMessage): TelegramAttachment | null {
  const kind = classifyTelegramInboundMedia(message);
  if (kind === "native_photo") return photoAtModelSize(message);
  if (kind === "image_document_candidate") return message.attachments[0] ?? null;
  return null;
}

/** The reply's photo is left out when it already comes as an earlier photo of the series. */
export function turnImageSources(
  message: TelegramMessage,
  replyTarget: TelegramMessage | null,
  earlierMessageIds: ReadonlySet<string> = new Set(),
): TurnImageSource[] {
  const sources: TurnImageSource[] = [];
  const current = imageAttachment(message);
  if (current !== null) sources.push({ attachment: current, role: "current" });
  const reply =
    replyTarget === null ||
    replyTarget.messageId === message.messageId ||
    earlierMessageIds.has(replyTarget.messageId)
      ? null
      : imageAttachment(replyTarget);
  if (reply !== null) sources.push({ attachment: reply, role: "reply" });
  return sources;
}

/** The message a private message answers, parsed by Eve and bound to the same chat and id. */
export function replyImageTarget(message: TelegramMessage): TelegramMessage | null {
  const raw = asRecord(message.raw.reply_to_message);
  if (raw === null || message.replyToMessage === undefined) return null;
  // A Rich Message's file is lifted out of its blocks, as for the current message.
  const parsed = parseQueuedTelegramUpdate({ message: raw, update_id: 0 });
  if (parsed?.kind !== "message") return null;
  const target = parsed.message;
  return target.chat.id === message.chat.id && target.messageId === message.replyToMessage.messageId
    ? target
    : null;
}

const EXTENSIONS: Readonly<Record<string, string>> = {
  "image/gif": "gif",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export const TURN_IMAGE_LABELS: Readonly<Record<TurnImageRole, string>> = {
  current: "Фото из текущего сообщения:",
  earlier: "Фото из прежнего сообщения этой серии:",
  reply: "Фото из сообщения, на которое ответили:",
};

/**
 * The turn text alone, or the text, each image after a line saying whose it is, and the parts of
 * the turn's documents (`telegram-turn-documents.ts`).
 */
export function turnMessageContent(
  text: string,
  images: readonly TurnImage[],
  documentParts: Exclude<UserContent, string> = [],
): string | UserContent {
  if (images.length === 0 && documentParts.length === 0) return text;
  const counts = new Map<TurnImageRole, number>();
  return [
    { text, type: "text" },
    ...images.flatMap((image) => {
      const index = (counts.get(image.role) ?? 0) + 1;
      counts.set(image.role, index);
      return [
        { text: TURN_IMAGE_LABELS[image.role], type: "text" as const },
        {
          data: image.base64,
          filename: `${image.role}-${index}.${EXTENSIONS[image.mediaType] ?? "img"}`,
          mediaType: image.mediaType,
          type: "file" as const,
        },
      ];
    }),
    ...documentParts,
  ];
}

export const TURN_IMAGE_UNAVAILABLE_LINES: Readonly<Record<TurnImageRole, string>> = {
  current:
    "Фото из текущего сообщения получить не удалось: не описывай его и скажи об этом человеку.",
  earlier:
    "Фото из прежних сообщений этой серии получить не удалось: не описывай их и скажи об этом человеку.",
  reply:
    "Фото из сообщения, на которое ответили, получить не удалось: не описывай его и скажи об этом человеку.",
};

/**
 * A photo sent as the answer to Mia's pending question: Eve answers with the caption alone and the
 * images never reach the request (owner, 4 December 2026).
 */
export const TURN_IMAGE_IN_ANSWER_LINE =
  "К этому ответу на твой вопрос приложено фото, но в запросе его нет: если оно нужно, открой его через `inspect_workspace_image`.";

export const TURN_IMAGE_UNSUPPORTED_LINE =
  "В этом ходе есть фото, но подключённая модель не видит изображений: не описывай их и скажи об этом человеку.";

/**
 * A context line for the photos that did not come, that the model cannot see, or that Eve leaves out
 * of an answer to Mia's question; null when none is missing.
 */
export function unavailableImagesContext(turnImages: TurnImages): string | null {
  if (turnImages.unsupported === true) return TURN_IMAGE_UNSUPPORTED_LINE;
  if (turnImages.inAnswer === true) return TURN_IMAGE_IN_ANSWER_LINE;
  if (turnImages.unavailable.length === 0) return null;
  return [...new Set(turnImages.unavailable)]
    .map((role) => TURN_IMAGE_UNAVAILABLE_LINES[role])
    .join("\n");
}

/**
 * Reads the images one by one; one that could not be had (null, or a failure logged by its code
 * alone: a provider message can quote the file) is named by its role.
 */
async function collectImages<Item>(
  items: readonly Item[],
  roleOf: (item: Item) => TurnImageRole,
  read: (item: Item) => Promise<{ base64: string; mediaType: string } | null>,
): Promise<TurnImages> {
  const images: TurnImage[] = [];
  const unavailable: TurnImageRole[] = [];
  for (const item of items) {
    const role = roleOf(item);
    try {
      const image = await read(item);
      if (image === null) unavailable.push(role);
      else images.push({ ...image, role });
    } catch (error) {
      console.warn(
        JSON.stringify({
          code: "AGENT_TURN_IMAGE_UNAVAILABLE",
          error: isAppError(error) ? error.code : error instanceof Error ? error.name : "unknown",
          role,
        }),
      );
      unavailable.push(role);
    }
  }
  return { images, unavailable };
}

/**
 * The earlier photos of the current series (an album), read by the workspace image reader with its
 * rights checks.
 */
export function viewEarlierImages<Location>(
  locations: readonly Location[],
  view: (location: Location) => Promise<{ base64: string; mediaType: string } | null>,
): Promise<TurnImages> {
  return collectImages(locations, () => "earlier", view);
}

export function loadTurnImages(
  sources: readonly TurnImageSource[],
  download: (attachment: TelegramAttachment) => Promise<Uint8Array>,
): Promise<TurnImages> {
  return collectImages(
    sources,
    (source) => source.role,
    async (source) => await modelImage(await download(source.attachment)),
  );
}
