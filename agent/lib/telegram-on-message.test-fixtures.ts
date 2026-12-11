/**
 * Shared Telegram authorization-boundary test fixtures.
 *
 * Exports:
 * - `BOT_USERNAME`: stable bot identity used by dispatch tests.
 * - `JOURNAL_ENTRY_ID`: the journal row the journal double gives a recorded group message.
 * - `privateMessage` and `groupMessage`: minimal parsed Eve Telegram messages.
 * - `telegramContext`: Telegram channel context with an observable sender.
 * - `repositories`: isolated application repository doubles for message-handler tests.
 * - `preparedTurnContext`, `journalEntry`: a prepared turn context and a person's journal entry
 *   with test defaults; a test names only what it changes.
 */
import type { TelegramContext, TelegramMessage } from "eve/channels/telegram";
import { vi } from "vitest";

import type { TelegramGroupJournalEntry } from "./telegram-group-journal-context.js";
import type { PreparedTelegramGroupTurnContext } from "./telegram-group-turn-context.js";
import { createTelegramMemoryContextBuilder } from "./telegram-turn-memory-context.js";
import type { TurnDocumentSource, TurnDocuments } from "./attachments/telegram-turn-documents.js";
import type { TurnImageSource, TurnImages } from "./attachments/telegram-turn-images.js";

export const BOT_USERNAME = "osinara_bot";
/** The journal row every recorded group message gets in these tests. */
export const JOURNAL_ENTRY_ID = "00000000-0000-4000-8000-000000000010";

export function privateMessage(text: string): TelegramMessage {
  return {
    attachments: [],
    caption: "",
    chat: { id: "telegram-101", type: "private" },
    from: { firstName: "Анна", id: "telegram-101", isBot: false, username: "anna" },
    messageId: "1",
    raw: { date: 1_700_000_000 },
    text,
  };
}

export function groupMessage(text: string): TelegramMessage {
  return {
    ...privateMessage(text),
    chat: { id: "group-101", title: "Группа", type: "group" },
  };
}

export function telegramContext() {
  const sendMessage = vi.fn().mockResolvedValue({});
  return {
    context: {
      telegram: {
        botUsername: BOT_USERNAME,
        sendMessage,
      },
    } as unknown as TelegramContext,
    sendMessage,
  };
}

export function repositories() {
  // Memory doubles stay observable while the handler receives the production-shaped builder.
  const memory = {
    createProfile: vi.fn().mockResolvedValue({
      generatedAt: "2026-08-08T00:00:00.000Z",
      profileViewRef: "view_00000000000000000000000000000001",
      subjects: [],
      totalCharacters: 0,
    }),
    retrieve: vi.fn().mockResolvedValue({
      memories: [],
      retrievedClaimIds: [],
      threads: { threads: [], totalCharacters: 0 },
    }),
  };
  return {
    memory,
    memoryContext: createTelegramMemoryContextBuilder(memory),
    attachmentReferences: {
      captureReplyTarget: vi.fn().mockResolvedValue(null),
      record: vi.fn().mockResolvedValue({
        attachmentId: "00000000-0000-4000-8000-000000000099",
        fileName: "семейный файл.pdf",
        kind: "document",
        mediaType: "application/pdf",
        size: 1_024,
        telegramMessageId: "1",
      }),
    },
    attachments: {
      persist: vi.fn().mockResolvedValue([]),
      stored: vi.fn().mockResolvedValue([]),
    },
    currentTime: {
      findTurnTimezone: vi.fn().mockResolvedValue(null),
    },
    conversations: {
      getByChatId: vi.fn().mockResolvedValue({
        familyId: "family-1",
        id: "conversation-private-1",
        label: "Анна",
        ownerUserId: "user-1",
        scope: "personal",
        scopePartitionKey: "user-1",
        telegramChatId: "telegram-101",
        telegramGroupId: null,
      }),
      getByGroupId: vi.fn().mockResolvedValue({
        familyId: "family-1",
        id: "conversation-group-1",
        label: "Группа",
        ownerUserId: null,
        scope: "family",
        scopePartitionKey: "family-1",
        telegramChatId: "group-101",
        telegramGroupId: "group-1",
      }),
      syncTimelineParticipants: vi.fn().mockResolvedValue([]),
    },
    family: {
      claimInvitation: vi.fn(),
    },
    followUps: {
      markTurn: vi.fn().mockResolvedValue(undefined),
      answeredRecently: vi.fn().mockResolvedValue(false),
    },
    groupContext: {
      prepare: vi.fn().mockResolvedValue(preparedTurnContext()),
    },
    hitl: {
      authorizeReply: vi.fn().mockResolvedValue("not_applicable"),
    },
    profilePolicies: {
      claimPendingGroupNotice: vi.fn().mockResolvedValue(null),
      markGroupNoticePresented: vi.fn().mockResolvedValue(undefined),
    },
    journal: {
      findSeriesSequences: vi.fn().mockResolvedValue([]),
      listBefore: vi.fn().mockResolvedValue([]),
      listRecent: vi.fn().mockResolvedValue([]),
      listRecentPage: vi.fn().mockResolvedValue({ entries: [], omittedBeforeSequence: null }),
      record: vi.fn().mockResolvedValue({
        entryId: JOURNAL_ENTRY_ID,
        replyToAgent: false,
        replyTargetUnavailable: false,
        replyToSequenceId: null,
        sequenceId: "1",
        status: "inserted",
      }),
    },
    memoryReview: {
      failInteractivePreparation: vi.fn().mockResolvedValue(undefined),
      observePassiveMessage: vi.fn().mockResolvedValue(null),
      prepareInteractiveTurn: vi.fn().mockResolvedValue(null),
    },
    proactiveDeliveries: {
      listPendingContext: vi.fn().mockResolvedValue(null),
    },
    turnInterjections: {
      findDeliveredContentKind: vi.fn().mockResolvedValue(null),
      findDeliveredContentKinds: vi.fn(async () => new Map()),
    },
    session: {
      hasRoute: vi.fn().mockResolvedValue(false),
      prepareTurn: vi.fn().mockResolvedValue({
        continuationToken: "telegram-101::",
        generation: 0,
        handoff: null,
        id: "session-1",
        rotated: false,
        sandboxSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    },
    sessionHandoff: {
      prepare: vi.fn().mockResolvedValue(undefined),
    },
    telegram: {
      claimFirstOwner: vi.fn(),
      findGroup: vi.fn().mockResolvedValue(null),
      findIdentity: vi.fn().mockResolvedValue(null),
      hasOwner: vi.fn(),
    },
    timeline: {
      recordInbound: vi.fn().mockResolvedValue({
        entryId: "00000000-0000-4000-8000-000000000011",
        replyTargetUnavailable: false,
        replyToSequenceId: null,
        sequenceId: "1",
        status: "inserted",
      }),
    },
    threadNotices: {
      complete: vi.fn(),
      fail: vi.fn(),
      takePending: vi.fn().mockResolvedValue(null),
    },
    turnImages: {
      allowedInExternalGroup: vi.fn<
        (group: { familyId: string; groupId: string }) => Promise<boolean>
      >(async () => true),
      enabled: false as boolean,
      load: vi.fn<(sources: readonly TurnImageSource[]) => Promise<TurnImages>>(async () => ({
        images: [],
        unavailable: [],
      })),
      view: vi.fn<
        (auth: unknown, location: unknown) => Promise<{ base64: string; mediaType: string } | null>
      >(async () => null),
    },
    turnDocuments: {
      allowedInExternalGroup: vi.fn<
        (group: { familyId: string; groupId: string }) => Promise<boolean>
      >(async () => true),
      enabled: false as boolean,
      load: vi.fn<
        (
          sources: readonly TurnDocumentSource[],
          sessionId: string,
          allowed?: () => Promise<boolean>,
        ) => Promise<TurnDocuments>
      >(async () => ({ documents: [], refused: [] })),
    },
    whisper: {
      close: vi.fn().mockResolvedValue(undefined),
      memoryContext: vi.fn().mockResolvedValue([]),
    },
  };
}

export function preparedTurnContext(
  overrides: Partial<PreparedTelegramGroupTurnContext> = {},
): PreparedTelegramGroupTurnContext {
  return {
    cursorSequence: "1",
    currentMessageEnvelope: "<current_telegram_message>test</current_telegram_message>",
    durableMessage: "<current_telegram_message>test</current_telegram_message>",
    omittedBeforeSequence: null,
    timelineOmission: null,
    unseenTimelineEntries: [],
    visibleEntryIds: ["00000000-0000-4000-8000-000000000010"],
    visibleTimelineEntries: [],
    ...overrides,
  };
}

export function journalEntry(
  overrides: Partial<TelegramGroupJournalEntry> & { sequenceId: string },
): TelegramGroupJournalEntry {
  return {
    actorId: "telegram-101",
    actorKind: "user",
    contentText: null,
    messageKind: "text",
    messageThreadId: null,
    replyToSequenceId: null,
    senderDisplayName: "Анна",
    senderUsername: null,
    sentAt: "2026-11-25T23:27:01.000Z",
    telegramMessageId: overrides.sequenceId,
    ...overrides,
  };
}
