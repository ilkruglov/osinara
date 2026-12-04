/**
 * Photos in the model's own request, through the Telegram message handler.
 *
 * Constructs covered:
 * - A private photo reaches Eve as the turn text plus an image file part, the photo at the size
 *   the model reads; with images off nothing is downloaded and the message stays text.
 * - An external group's photo goes in only with the group's image right, read again live before
 *   the download.
 * - A photo that could not be had leaves a context line instead of a silent gap; so does a photo
 *   the configured model cannot see.
 * - A photo that answers Mia's pending question reaches the model only as its caption (Eve answers
 *   with the text); a context line says a photo came and how to open it (owner, 4 December 2026).
 * - The earlier photos that come with the current one are those of its series (an album): not a
 *   document of the author, not a photo outside the series, and in a new group session too
 *   (review, 4 December 2026).
 */
import type { TelegramMessage } from "eve/channels/telegram";
import { describe, expect, it, vi } from "vitest";

import {
  TURN_IMAGE_IN_ANSWER_LINE,
  TURN_IMAGE_LABELS,
  TURN_IMAGE_UNAVAILABLE_LINES,
  TURN_IMAGE_UNSUPPORTED_LINE,
} from "./attachments/telegram-turn-images.js";
import { TELEGRAM_SERIES_MARKER_KEY } from "./telegram-message-series.js";
import {
  BOT_USERNAME,
  groupMessage,
  journalEntry,
  preparedTurnContext,
  privateMessage,
  repositories,
  telegramContext,
} from "./telegram-on-message.test-fixtures.js";
import { createTelegramMessageHandler } from "./telegram-on-message.js";

const SIZES = [
  { file_id: "photo-small", file_unique_id: "s", height: 90, width: 90 },
  { file_id: "photo-1280", file_unique_id: "m", height: 1280, width: 960 },
  { file_id: "photo-2560", file_unique_id: "l", height: 2560, width: 1920 },
];

function withPhoto(message: TelegramMessage): TelegramMessage {
  return {
    ...message,
    attachments: [
      { fileId: "photo-2560", fileUniqueId: "l", kind: "photo", mediaType: "image/jpeg", size: 9 },
    ],
    raw: { ...message.raw, photo: SIZES },
  };
}

function inSeries(message: TelegramMessage, telegramMessageIds: string[]): TelegramMessage {
  return {
    ...message,
    raw: {
      ...message.raw,
      [TELEGRAM_SERIES_MARKER_KEY]: { addressed: true, role: "current", telegramMessageIds },
    },
  };
}

function externalGroup(repository: ReturnType<typeof repositories>) {
  repository.telegram.findGroup.mockResolvedValue({
    familyId: "family-1",
    groupId: "group-1",
    messageMode: "addressed_only",
    telegramChatId: "group-101",
    toolAllowlist: ["inspect_workspace_image"],
    type: "external",
  });
  repository.attachmentReferences.record.mockResolvedValue({
    attachmentId: "00000000-0000-4000-8000-000000000042",
    kind: "photo",
    mediaType: "image/jpeg",
    size: 9,
    telegramMessageId: "1",
  });
}

function photoEntry(sequenceId: string, attachmentId: string) {
  return journalEntry({
    attachment: { attachmentId, kind: "photo", mediaType: "image/jpeg" },
    messageKind: "photo",
    sequenceId,
    telegramUserId: "telegram-101",
  });
}

function ownerRepositories() {
  const repository = repositories();
  repository.telegram.findIdentity.mockResolvedValue({
    familyId: "family-1",
    role: "owner",
    userId: "user-1",
  });
  return repository;
}

function imagesOn(repository: ReturnType<typeof repositories>, unavailable: string[] = []) {
  const load = vi.fn().mockResolvedValue({
    images:
      unavailable.length === 0
        ? [{ base64: "QUJD", mediaType: "image/jpeg", role: "current" }]
        : [],
    unavailable,
  });
  repository.turnImages = { ...repository.turnImages, enabled: true, load, view: vi.fn() };
  return load;
}

describe("photos in the model's own request", () => {
  it("sends a private photo as an image part next to the turn text", async () => {
    const repository = ownerRepositories();
    const load = imagesOn(repository);

    const result = await createTelegramMessageHandler(repository)(
      telegramContext().context,
      withPhoto(privateMessage("что на фото?")),
    );

    expect(load).toHaveBeenCalledWith([
      { attachment: expect.objectContaining({ fileId: "photo-1280" }), role: "current" },
    ]);
    expect(result?.message).toEqual([
      { text: expect.stringContaining("<current_telegram_message>"), type: "text" },
      { text: TURN_IMAGE_LABELS.current, type: "text" },
      { data: "QUJD", filename: "current-1.jpg", mediaType: "image/jpeg", type: "file" },
    ]);
  });

  it("downloads nothing and keeps text when the model does not read images", async () => {
    const repository = ownerRepositories();
    const load = vi.fn();
    repository.turnImages = { ...repository.turnImages, enabled: false, load, view: vi.fn() };

    const result = await createTelegramMessageHandler(repository)(
      telegramContext().context,
      withPhoto(privateMessage("что на фото?")),
    );

    expect(load).not.toHaveBeenCalled();
    expect(typeof result?.message).toBe("string");
    // The prompt says photos are seen; this model sees none, and the turn says so.
    expect(result?.context).toContain(TURN_IMAGE_UNSUPPORTED_LINE);
  });

  it("reads the group's image right again before the download", async () => {
    const repository = repositories();
    const load = imagesOn(repository);
    externalGroup(repository);
    repository.turnImages.allowedInExternalGroup.mockResolvedValue(false);

    const result = await createTelegramMessageHandler(repository)(
      telegramContext().context,
      withPhoto(groupMessage(`@${BOT_USERNAME} что изображено?`)),
    );

    expect(repository.turnImages.allowedInExternalGroup).toHaveBeenCalledWith({
      familyId: "family-1",
      groupId: "group-1",
    });
    expect(load).not.toHaveBeenCalled();
    expect(typeof result?.message).toBe("string");
  });

  it("sends an external group's photo only with the group's image right", async () => {
    const repository = repositories();
    const load = imagesOn(repository);
    externalGroup(repository);

    const result = await createTelegramMessageHandler(repository)(
      telegramContext().context,
      withPhoto(groupMessage(`@${BOT_USERNAME} что изображено?`)),
    );

    expect(load).toHaveBeenCalledTimes(1);
    expect(Array.isArray(result?.message)).toBe(true);
  });

  it("names a photo that did not come instead of leaving a silent gap", async () => {
    const repository = ownerRepositories();
    imagesOn(repository, ["current", "reply"]);

    const result = await createTelegramMessageHandler(repository)(
      telegramContext().context,
      withPhoto(privateMessage("что на фото?")),
    );

    expect(typeof result?.message).toBe("string");
    // One context line for all missing photos: Eve makes each line a message of its own.
    expect(result?.context).toContain(
      [TURN_IMAGE_UNAVAILABLE_LINES.current, TURN_IMAGE_UNAVAILABLE_LINES.reply].join("\n"),
    );
  });

  it("says a photo came with the answer to Mia's pending question, which carries only text", async () => {
    const repository = ownerRepositories();
    const load = imagesOn(repository);
    repository.hitl.authorizeReply.mockResolvedValue("authorized");
    const base = withPhoto(privateMessage("вот этот"));
    const answer: TelegramMessage = {
      ...base,
      messageId: "6",
      raw: {
        ...base.raw,
        reply_to_message: {
          chat: { id: "telegram-101", type: "private" },
          date: 1_700_000_000,
          from: { first_name: "Мия", id: 7, is_bot: true },
          message_id: 5,
          text: "Какой из двух взять?",
        },
      },
      replyToMessage: {
        chat: base.chat,
        from: { firstName: "Мия", id: "7", isBot: true },
        messageId: "5",
      },
    };

    const result = await createTelegramMessageHandler(repository)(
      telegramContext().context,
      answer,
    );

    expect(result).not.toHaveProperty("replyHandling");
    expect(result?.context).toContain(TURN_IMAGE_IN_ANSWER_LINE);
    // Eve drops the images of such a turn: nothing is downloaded, and a failed download could not
    // tell the model a photo it can still open is lost (repeat review, 4 December 2026).
    expect(load).not.toHaveBeenCalled();
  });

  // An album is one message to the person: the earlier photos come with the last one, at once.
  it("sends the earlier photos of the current series with the current one", async () => {
    const repository = ownerRepositories();
    const load = imagesOn(repository);
    const view = vi.fn().mockResolvedValue({ base64: "RUFS", mediaType: "image/png" });
    repository.turnImages = { ...repository.turnImages, enabled: true, load, view };
    repository.attachments.stored.mockResolvedValue([
      {
        mediaType: "image/png",
        path: "inbox/40/z.png",
        scope: "personal",
        telegramMessageId: "40",
      },
      {
        mediaType: "image/png",
        path: "inbox/41/a.png",
        scope: "personal",
        telegramMessageId: "41",
      },
      {
        mediaType: "application/pdf",
        path: "inbox/42/b.pdf",
        scope: "personal",
        telegramMessageId: "42",
      },
    ]);

    const result = await createTelegramMessageHandler(repository)(
      telegramContext().context,
      inSeries(withPhoto(privateMessage("и ещё вот")), ["41", "42"]),
    );

    // Message 40 lies outside the series: the model opens it with the tool when it needs it.
    expect(view).toHaveBeenCalledTimes(1);
    expect(view).toHaveBeenCalledWith(expect.anything(), {
      scope: "personal",
      telegramMessageId: "41",
    });
    expect(result?.message).toEqual([
      { text: expect.stringContaining("<current_telegram_message>"), type: "text" },
      { text: TURN_IMAGE_LABELS.earlier, type: "text" },
      { data: "RUFS", filename: "earlier-1.png", mediaType: "image/png", type: "file" },
      { text: TURN_IMAGE_LABELS.current, type: "text" },
      { data: "QUJD", filename: "current-1.jpg", mediaType: "image/jpeg", type: "file" },
    ]);
  });

  // Repeat review, 4 December 2026: the reply's photo was dropped for being in the series, though
  // the earlier photo itself was not found, and nothing said so.
  it("keeps the reply's photo when the series' earlier photo is not found", async () => {
    const repository = ownerRepositories();
    const load = imagesOn(repository);
    const message: TelegramMessage = {
      ...privateMessage("Мия, что это?"),
      raw: {
        date: 1_700_000_000,
        reply_to_message: {
          chat: { id: "telegram-101", type: "private" },
          date: 1_700_000_000,
          from: { first_name: "Анна", id: "telegram-101", is_bot: false },
          message_id: 41,
          photo: SIZES,
        },
      },
      replyToMessage: {
        chat: { id: "telegram-101", type: "private" },
        from: { firstName: "Анна", id: "telegram-101", isBot: false },
        messageId: "41",
      },
    };

    await createTelegramMessageHandler(repository)(
      telegramContext().context,
      inSeries(message, ["41"]),
    );

    expect(load).toHaveBeenCalledWith([
      { attachment: expect.objectContaining({ fileId: "photo-1280" }), role: "reply" },
    ]);
  });

  it("takes only the series' photos of an external group author, not a document", async () => {
    const repository = repositories();
    const load = imagesOn(repository);
    const view = vi.fn().mockResolvedValue({ base64: "RUFS", mediaType: "image/png" });
    repository.turnImages = { ...repository.turnImages, enabled: true, load, view };
    externalGroup(repository);
    repository.groupContext.prepare.mockResolvedValue(
      preparedTurnContext({
        unseenTimelineEntries: [
          photoEntry("40", "00000000-0000-4000-8000-000000000040"),
          photoEntry("41", "00000000-0000-4000-8000-000000000041"),
          journalEntry({
            attachment: {
              attachmentId: "00000000-0000-4000-8000-000000000043",
              fileName: "readme.txt",
              kind: "document",
              mediaType: "text/plain",
            },
            messageKind: "document",
            sequenceId: "43",
            telegramUserId: "telegram-101",
          }),
        ],
      }),
    );

    const result = await createTelegramMessageHandler(repository)(
      telegramContext().context,
      inSeries(withPhoto(groupMessage(`@${BOT_USERNAME} и вот`)), ["41", "43"]),
    );

    expect(view).toHaveBeenCalledTimes(1);
    expect(view).toHaveBeenCalledWith(expect.anything(), {
      attachmentId: "00000000-0000-4000-8000-000000000041",
      scope: "group",
    });
    // Several missing photos are joined in one context line.
    const context = (result?.context ?? []).join("\n");
    for (const line of Object.values(TURN_IMAGE_UNAVAILABLE_LINES)) {
      expect(context).not.toContain(line);
    }
  });

  it("sends a group album's earlier photo in a new session, which has no unseen delta", async () => {
    const repository = repositories();
    const load = imagesOn(repository);
    const view = vi.fn().mockResolvedValue({ base64: "RUFS", mediaType: "image/png" });
    repository.turnImages = { ...repository.turnImages, enabled: true, load, view };
    externalGroup(repository);
    repository.groupContext.prepare.mockResolvedValue(
      preparedTurnContext({
        visibleTimelineEntries: [
          {
            ...photoEntry("41", "00000000-0000-4000-8000-000000000041"),
            entryId: "00000000-0000-4000-8000-000000000141",
          },
        ],
      }),
    );

    const result = await createTelegramMessageHandler(repository)(
      telegramContext().context,
      inSeries(withPhoto(groupMessage(`@${BOT_USERNAME} и вот`)), ["41"]),
    );

    expect(view).toHaveBeenCalledWith(expect.anything(), {
      attachmentId: "00000000-0000-4000-8000-000000000041",
      scope: "group",
    });
    expect(Array.isArray(result?.message) && result.message.length).toBe(5);
  });
});
