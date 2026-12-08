/**
 * Telegram inbound handler dependency contract and production adapters.
 *
 * Exports:
 * - `TelegramMessageRepositories`: explicit repository surface consumed by authorization handling.
 * - `productionTelegramMessageRepositories`: PostgreSQL, attachment, notice, and workspace adapters.
 */
import { workspaceAttachmentImporter } from "./attachments/telegram-attachment-materializer.js";
import {
  telegramGroupAttachmentRepository,
  type TelegramGroupAttachmentRepository,
} from "./attachments/telegram-group-attachment-repository.js";
import type { createTelegramWorkspaceAttachmentImporter } from "./attachments/telegram-workspace-attachments.js";
import { conversationRepository } from "./conversation-repository.js";
import { conversationTimelineRepository } from "./conversation-timeline-repository.js";
import { currentTimeRepository } from "./current-time-repository.js";
import { familyRepository, type FamilyRepository } from "./family-repository.js";
import {
  telegramFollowUpWindowRepository,
  type TelegramFollowUpWindowRepository,
} from "./telegram-follow-up-window.js";
import { profileProjectionPolicyRepository } from "./profile-projection-policy-repository.js";
import { proactiveDeliveryRepository } from "./proactive-deliveries/proactive-delivery-repository.js";
import { prepareSessionHandoff, type SessionHandoffPreparer } from "./sessions/session-handoff.js";
import { sessionRepository } from "./sessions/session-repository.js";
import {
  telegramGroupJournalRepository,
  type TelegramGroupJournalRepository,
} from "./telegram-group-journal-repository.js";
import {
  telegramGroupTurnContextPreparer,
  type TelegramGroupTurnContextPreparer,
} from "./telegram-group-turn-context.js";
import {
  telegramHitlApprovalRepository,
  type TelegramHitlApprovalRepository,
} from "./telegram-hitl/approval-repository.js";
import {
  productionMemoryThreadNotices,
  type MemoryThreadNoticeDeliveryRepository,
} from "./telegram-memory-thread-notice.js";
import { telegramRepository, type TelegramRepository } from "./telegram-repository.js";
import { downloadTelegramAttachment } from "./attachments/telegram-attachment-download.js";
import {
  loadTurnImages,
  type TurnImageSource,
  type TurnImages,
} from "./attachments/telegram-turn-images.js";
import { documentInfoReader } from "./attachments/document-info-process.js";
import { deepSeekFiles, primaryReadsImages } from "./model-registry.js";
import type { DeepSeekFilesClient } from "./deepseek/deepseek-files.js";
import {
  loadTurnDocuments,
  type TurnDocumentSource,
  type TurnDocuments,
} from "./attachments/telegram-turn-documents.js";
import { sessionFileRepository } from "./sessions/session-file-repository.js";
import { loadCurrentExternalGroupCapabilities } from "./tool-policy/external-group-live-policy.js";
import { inspectWorkspaceImage } from "./workspaces/workspace-image-inspection.js";
import type { WorkspaceImageLocation } from "./workspaces/workspace-image-source.js";
import type { WorkspaceAuthorization } from "./workspaces/workspace-repository.js";
import { memoryReviewRepository } from "./memory-review/memory-review-repository.js";
import {
  buildTelegramMemoryContext,
  buildTelegramWhisperMemoryContext,
} from "./telegram-turn-memory-context.js";
import { turnInterjectionRepository } from "./turn-interjection/turn-interjection-repository.js";
import { telegramWhisperGate } from "./whisper/telegram-whisper-gate.js";
import type { TelegramWhisperTurnDependencies } from "./whisper/telegram-whisper-turn.js";

export interface TelegramMessageRepositories {
  attachmentReferences: Pick<TelegramGroupAttachmentRepository, "captureReplyTarget" | "record">;
  attachments: Pick<
    ReturnType<typeof createTelegramWorkspaceAttachmentImporter>,
    "persist" | "stored"
  >;
  conversations: Pick<
    typeof conversationRepository,
    "getByChatId" | "getByGroupId" | "syncTimelineParticipants"
  >;
  currentTime: Pick<typeof currentTimeRepository, "findTurnTimezone">;
  /** Retrieved memory for the accepted turn, delivered as context rather than as instructions. */
  memoryContext: typeof buildTelegramMemoryContext;
  threadNotices: MemoryThreadNoticeDeliveryRepository;
  profilePolicies: Pick<
    typeof profileProjectionPolicyRepository,
    "claimPendingGroupNotice" | "markGroupNoticePresented"
  >;
  family: Pick<FamilyRepository, "claimInvitation">;
  /** Whether Mia answered this person just now, in a group whose mode continues a conversation. */
  followUps: Pick<TelegramFollowUpWindowRepository, "answeredRecently">;
  groupContext: { prepare: TelegramGroupTurnContextPreparer };
  hitl: Pick<TelegramHitlApprovalRepository, "authorizeReply">;
  journal: Pick<
    TelegramGroupJournalRepository,
    "findSeriesSequences" | "listRecent" | "listRecentPage" | "record"
  >;
  memoryReview: Pick<
    typeof memoryReviewRepository,
    "failInteractivePreparation" | "observePassiveMessage" | "prepareInteractiveTurn"
  >;
  proactiveDeliveries: Pick<typeof proactiveDeliveryRepository, "listPendingContext">;
  session: Pick<typeof sessionRepository, "hasRoute" | "prepareTurn">;
  /** Summarizes the session the turn limit retired for the one that replaces it. */
  sessionHandoff: { prepare: SessionHandoffPreparer };
  telegram: TelegramRepository;
  timeline: Pick<typeof conversationTimelineRepository, "recordInbound">;
  turnInterjections: Pick<
    typeof turnInterjectionRepository,
    "findDeliveredContentKind" | "findDeliveredContentKinds"
  >;
  /** Photos of the current message and its reply target, for the model's own request. */
  turnImages: {
    /** The external group's image right as it stands now, read right before a download. */
    allowedInExternalGroup(group: { familyId: string; groupId: string }): Promise<boolean>;
    enabled: boolean;
    load(sources: readonly TurnImageSource[]): Promise<TurnImages>;
    /** An earlier photo of the person, read with the workspace reader's rights checks. */
    view(
      auth: WorkspaceAuthorization,
      location: WorkspaceImageLocation,
    ): Promise<{ base64: string; mediaType: string } | null>;
  };
  /** Documents of the current message and its reply target, read by the model in its request. */
  turnDocuments: {
    /** The external group's documents right as it stands now, read right before a download. */
    allowedInExternalGroup(group: { familyId: string; groupId: string }): Promise<boolean>;
    enabled: boolean;
    /**
     * Uploads the documents for the session's request and records their files for it; `allowed`
     * reads an external group's right again before each upload.
     */
    load(
      sources: readonly TurnDocumentSource[],
      sessionId: string,
      allowed?: () => Promise<boolean>,
    ): Promise<TurnDocuments>;
  };
  /** Removes a whisper's placeholder and reads memory for it without the group's skill hint. */
  whisper: TelegramWhisperTurnDependencies["whisper"];
}

// Production wiring stays separate from authorization flow so tests can replace every side effect.
function productionTurnDocuments(
  files: DeepSeekFilesClient | null,
): TelegramMessageRepositories["turnDocuments"] {
  return {
    allowedInExternalGroup: async (group) =>
      (await loadCurrentExternalGroupCapabilities(group)).has("read_documents"),
    enabled: files !== null,
    load: (sources, sessionId, allowed) =>
      files === null
        ? Promise.resolve({
            documents: [],
            refused: sources.map((source) => ({
              reason: "unsupported" as const,
              role: source.role,
            })),
          })
        : loadTurnDocuments(sources, {
            ...(allowed === undefined ? {} : { allowed }),
            discard: (fileId) => files.delete(fileId),
            download: downloadTelegramAttachment,
            inspect: documentInfoReader,
            record: (file) =>
              sessionFileRepository.record({ ...file, sessionId, uploadedAt: new Date() }),
            upload: (document) => files.upload(document),
          }),
  };
}

export const productionTelegramMessageRepositories = {
  attachmentReferences: telegramGroupAttachmentRepository,
  attachments: workspaceAttachmentImporter,
  conversations: conversationRepository,
  currentTime: currentTimeRepository,
  memoryContext: buildTelegramMemoryContext,
  profilePolicies: profileProjectionPolicyRepository,
  family: familyRepository,
  followUps: telegramFollowUpWindowRepository,
  groupContext: { prepare: telegramGroupTurnContextPreparer },
  hitl: telegramHitlApprovalRepository,
  journal: telegramGroupJournalRepository,
  memoryReview: memoryReviewRepository,
  proactiveDeliveries: proactiveDeliveryRepository,
  session: sessionRepository,
  sessionHandoff: { prepare: (input) => prepareSessionHandoff(input) },
  turnImages: {
    allowedInExternalGroup: async (group) =>
      (await loadCurrentExternalGroupCapabilities(group)).has("inspect_workspace_image"),
    enabled: primaryReadsImages,
    load: (sources) => loadTurnImages(sources, downloadTelegramAttachment),
    async view(auth, location) {
      const result = await inspectWorkspaceImage(auth, location);
      return "image" in result ? result.image : null;
    },
  },
  turnDocuments: productionTurnDocuments(deepSeekFiles),
  turnInterjections: turnInterjectionRepository,
  telegram: telegramRepository,
  timeline: conversationTimelineRepository,
  threadNotices: productionMemoryThreadNotices,
  whisper: {
    close: (chatId, marker) => telegramWhisperGate.close(chatId, marker),
    memoryContext: buildTelegramWhisperMemoryContext,
  },
} satisfies TelegramMessageRepositories;
