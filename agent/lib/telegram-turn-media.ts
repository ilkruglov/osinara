/**
 * The photos and documents of a turn, prepared for the model's own request.
 *
 * Exports:
 * - `preparedTurnImages`: the photo of the current message, of the message it answers and of the
 *   earlier messages of its series (plan 2026-12-03, part 1).
 * - `preparedTurnDocuments`: the PDF, Word or PowerPoint file of the current message and of the
 *   message it answers, uploaded to DeepSeek for the turn's session (part 2).
 * - `uniqueAttachments`: one reference per attachment.
 *
 * Key construct:
 * - Both follow one rule set: in an external group only with the group's right, read again live
 *   right before a download; nothing is downloaded for an answer to Mia's pending question (Eve
 *   sends its caption alone); a model that cannot take the media says so in the turn.
 */
import type { StoredTelegramAttachment } from "./attachments/telegram-workspace-attachments.js";
import {
  replyImageTarget,
  turnImageSources,
  viewEarlierImages,
  type TurnImages,
} from "./attachments/telegram-turn-images.js";
import { turnDocumentSources, type TurnDocuments } from "./attachments/telegram-turn-documents.js";
import { isTelegramImageDocumentCandidate } from "./attachments/telegram-vision-attachment.js";
import type { PreparedTelegramGroupTurnContext } from "./telegram-group-turn-context.js";
import {
  telegramAttachmentScope,
  telegramWorkspaceAuthorization,
} from "./telegram-on-message-context.js";
import { telegramReplyAttachmentTarget } from "./telegram-reply-attachment.js";
import { unseenAttachmentReferences } from "./telegram-series-attachments.js";
import type { TelegramTurnPreparationInput } from "./telegram-turn-preparation.js";
import { envelopeReplacedByReplyText } from "./telegram-turn-result.js";
import type { WorkspaceImageLocation } from "./workspaces/workspace-image-source.js";

const NO_TURN_IMAGES: TurnImages = { images: [], unavailable: [] };

/**
 * The photo of the current message, of the message it answers, and of the earlier messages of its
 * series (an album is one message to the person), for the model's own request. Other photos the
 * model opens with the tool. In an external group only with the group's image right, read again
 * live right before the download (review, 4 December 2026).
 */
export async function preparedTurnImages(
  input: TelegramTurnPreparationInput,
  earlierStored: readonly StoredTelegramAttachment[],
  turnContext: PreparedTelegramGroupTurnContext,
): Promise<TurnImages> {
  const { actor, decision, externalAllowlist, group, message, repositories, series } = input;
  const trusted = group === null || group.type === "family_private";
  if (!trusted && externalAllowlist?.has("inspect_workspace_image") !== true) return NO_TURN_IMAGES;
  const seriesIds = new Set(series?.role === "current" ? series.telegramMessageIds : []);
  seriesIds.delete(message.messageId);
  const scope = telegramAttachmentScope(decision);
  // A new session has no unseen delta; the series' photos are then in its first timeline page.
  const groupReferences = group
    ? unseenAttachmentReferences(
        [...turnContext.unseenTimelineEntries, ...turnContext.visibleTimelineEntries],
        actor.id,
      )
    : [];
  const earlierFiles = earlierStored.filter(
    (file) => seriesIds.has(file.telegramMessageId) && file.mediaType.startsWith("image/"),
  );
  const earlierReferences = uniqueAttachments(groupReferences).filter(
    (reference) =>
      seriesIds.has(reference.telegramMessageId) &&
      (reference.kind === "photo" || isTelegramImageDocumentCandidate(reference)),
  );
  const earlier: WorkspaceImageLocation[] = [
    ...earlierFiles.map((file) => ({
      scope: file.scope,
      telegramMessageId: file.telegramMessageId,
    })),
    ...earlierReferences.map((reference) => ({ attachmentId: reference.attachmentId, scope })),
  ];
  const replyTarget =
    group === null ? replyImageTarget(message) : telegramReplyAttachmentTarget(message, group);
  // The reply's photo is left out only when it really comes as an earlier one.
  const sources = turnImageSources(
    message,
    replyTarget,
    new Set([...earlierFiles, ...earlierReferences].map((item) => item.telegramMessageId)),
  );
  if (earlier.length === 0 && sources.length === 0) return NO_TURN_IMAGES;
  if (!repositories.turnImages.enabled) return { ...NO_TURN_IMAGES, unsupported: true };
  // An answer to Mia's pending question reaches the model as its caption alone (Eve drops the
  // images): nothing to download, the turn only says a photo came (owner, 4 December 2026).
  if (envelopeReplacedByReplyText(message, input.reply.replyHandling)) {
    return { ...NO_TURN_IMAGES, inAnswer: true };
  }
  if (
    group !== null &&
    !trusted &&
    !(await repositories.turnImages.allowedInExternalGroup({
      familyId: group.familyId,
      groupId: group.groupId,
    }))
  ) {
    return NO_TURN_IMAGES;
  }
  const auth = telegramWorkspaceAuthorization(decision, group, message);
  const album = await viewEarlierImages(earlier, (location) =>
    repositories.turnImages.view(auth, location),
  );
  const current =
    sources.length === 0 ? NO_TURN_IMAGES : await repositories.turnImages.load(sources);
  return {
    images: [...album.images, ...current.images],
    unavailable: [...album.unavailable, ...current.unavailable],
  };
}

const NO_TURN_DOCUMENTS: TurnDocuments = { documents: [], refused: [] };

/**
 * The document of the current message and of the message it answers, uploaded to DeepSeek for the
 * turn's session and named by id in the request (plan 2026-12-03, part 2). In an external group
 * only with the group's documents right, read again live before the download and before each
 * upload.
 */
export async function preparedTurnDocuments(
  input: TelegramTurnPreparationInput,
  sessionId: string,
): Promise<TurnDocuments> {
  const { externalAllowlist, group, message, repositories } = input;
  const trusted = group === null || group.type === "family_private";
  if (!trusted && externalAllowlist?.has("read_documents") !== true) return NO_TURN_DOCUMENTS;
  const replyTarget =
    group === null ? replyImageTarget(message) : telegramReplyAttachmentTarget(message, group);
  const sources = turnDocumentSources(message, replyTarget);
  if (sources.length === 0) return NO_TURN_DOCUMENTS;
  const refuseAll = (reason: "in_answer" | "unsupported"): TurnDocuments => ({
    documents: [],
    refused: sources.map((source) => ({ reason, role: source.role })),
  });
  if (!repositories.turnDocuments.enabled) return refuseAll("unsupported");
  if (envelopeReplacedByReplyText(message, input.reply.replyHandling))
    return refuseAll("in_answer");
  if (group === null || trusted) return await repositories.turnDocuments.load(sources, sessionId);
  const allowed = () =>
    repositories.turnDocuments.allowedInExternalGroup({
      familyId: group.familyId,
      groupId: group.groupId,
    });
  if (!(await allowed())) return NO_TURN_DOCUMENTS;
  // Read again before each upload: a right revoked during a download stops the document there.
  return await repositories.turnDocuments.load(sources, sessionId, allowed);
}

/** One reference per attachment: a reply target may also be an unseen message of the author. */
export function uniqueAttachments<T extends { attachmentId: string }>(
  attachments: readonly T[],
): T[] {
  return [
    ...new Map(attachments.map((attachment) => [attachment.attachmentId, attachment])).values(),
  ];
}
