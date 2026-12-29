/**
 * Turns started by a message whose attachment the external group may not read (plan
 * 2026-12-29-refused-media-note).
 *
 * Constructs covered:
 * - `createTelegramMessageHandler`: a caption calls Mia and continues her conversation like any
 *   text; a wordless file, photo or voice in reply to her starts a turn, a wordless sticker,
 *   animation or video does not; without a reply to her nothing wordless starts a turn, the
 *   follow-up window included. Every such message is journaled.
 * - The turn's message carries the note before the caption.
 */
import { parseTelegramUpdate, type TelegramMessage } from "eve/channels/telegram";
import { describe, expect, it, vi } from "vitest";

import {
  BOT_USERNAME,
  groupMessage,
  preparedTurnContext,
  repositories,
  telegramContext,
} from "./telegram-on-message.test-fixtures.js";
import {
  currentTelegramMessageEnvelope,
  currentTelegramMessageText,
} from "./telegram-current-message-envelope.js";
import { TELEGRAM_SERIES_MARKER_KEY } from "./telegram-message-series.js";
import { createTelegramMessageHandler } from "./telegram-on-message.js";
import { describeRefusedMedia } from "./telegram-refused-media.js";

const file = (extra: Record<string, unknown> = {}) => ({ file_id: "file-1", ...extra });
const transcript = file({ file_name: "meeting_transcript.md", file_size: 206_544 });

const EXTERNAL_GROUP = {
  familyId: "family-1",
  groupId: "group-1",
  messageMode: "all",
  telegramChatId: "group-101",
  toolAllowlist: ["read_documents"],
  type: "external",
} as const;

/** The message as the ingress stores it, in the group of the handler's fixtures. */
function refused(content: Record<string, unknown>, replyToMia = false): TelegramMessage {
  const stored = describeRefusedMedia({
    message: {
      chat: { id: -101, type: "supergroup" },
      date: 1_700_000_000,
      from: { first_name: "Анна", id: 101, is_bot: false },
      message_id: 2,
      ...content,
    },
    update_id: 7,
  });
  const update = stored && parseTelegramUpdate(stored);
  if (update?.kind !== "message") throw new Error("AGENT_TEST_REFUSED_MEDIA_DROPPED");
  const { attachments, caption, raw, text } = update.message;
  return {
    ...groupMessage(text),
    attachments,
    caption,
    raw,
    ...(replyToMia
      ? {
          replyToMessage: {
            chat: { id: "group-101", type: "group" },
            from: { id: "bot-1", isBot: true, username: BOT_USERNAME },
            messageId: "1",
          },
        }
      : {}),
  };
}

async function handle(
  message: TelegramMessage,
  answeredRecently = false,
  repository = repositories(),
) {
  // The turn's message as production composes it, so a lost note shows in the result.
  repository.groupContext.prepare.mockImplementation(async (input) => ({
    ...preparedTurnContext(),
    durableMessage: currentTelegramMessageEnvelope(input),
  }));
  repository.telegram.findGroup.mockResolvedValue(EXTERNAL_GROUP);
  repository.followUps.answeredRecently.mockResolvedValue(answeredRecently);
  const memoryContext = vi.fn().mockResolvedValue([]);
  const handler = createTelegramMessageHandler({ ...repository, memoryContext });
  const result = await handler(telegramContext().context, message);
  expect(repository.journal.record).toHaveBeenCalledTimes(1);
  return { memoryContext, repository, result };
}

describe("a message with a refused attachment", () => {
  it("starts a turn by its caption and shows the model the note before it", async () => {
    const { memoryContext, result } = await handle(
      refused({ caption: "Мия, а щас видишь?", document: transcript }),
    );

    expect(currentTelegramMessageText(String(result?.message))).toBe(
      "[файл meeting_transcript.md, 202 КБ, в этом чате не открывается]\nМия, а щас видишь?",
    );
    // Its own words are what memory is asked about.
    expect(memoryContext).toHaveBeenCalledWith(
      expect.objectContaining({ query: "Мия, а щас видишь?" }),
    );
  });

  // Review of 29 December 2026: the turn of a wordless file looked nothing up in memory.
  it("looks memory up by the note when there are no words", async () => {
    const { memoryContext } = await handle(refused({ document: transcript }, true));

    expect(memoryContext).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "[файл meeting_transcript.md, 202 КБ, в этом чате не открывается]",
      }),
    );
  });

  it("answers Mia's open question with the note", async () => {
    const repository = repositories();
    repository.hitl.authorizeReply.mockResolvedValue("authorized");
    const { result } = await handle(refused({ photo: [file()] }, true), false, repository);

    expect(result?.replyText).toBe("[фото, в этом чате не открывается]");
  });

  // «Что скажешь?» and then the photo: one series, whose last message has no words of its own.
  it.each<[string, Record<string, unknown>]>([
    ["a photo", { photo: [file()] }],
    ["a video of an album", { media_group_id: "a", video: file() }],
  ])("goes on with the question a series opened before %s", async (_case, content) => {
    const last = refused(content);
    const { memoryContext, result } = await handle(
      {
        ...last,
        raw: {
          ...last.raw,
          [TELEGRAM_SERIES_MARKER_KEY]: {
            addressed: false,
            followsUp: true,
            role: "current",
            telegramMessageIds: ["1", "2"],
            words: "что скажешь?",
          },
        },
      },
      true,
    );

    expect(result).not.toBeNull();
    // Memory is asked about the question, not about the photo that followed it.
    expect(memoryContext).toHaveBeenCalledWith(expect.objectContaining({ query: "что скажешь?" }));
  });

  it("answers an album that ends with a video when its photos ask", async () => {
    const last = refused({ media_group_id: "a", video: file() }, true);
    const marker = {
      addressed: true,
      followsUp: false,
      role: "current",
      telegramMessageIds: ["1", "2"],
      words: "",
    };
    const { result } = await handle({
      ...last,
      raw: { ...last.raw, [TELEGRAM_SERIES_MARKER_KEY]: marker },
    });

    expect(result).not.toBeNull();
  });

  // A failed or restarted series leaves its tail in the queue with the address alone.
  it("answers the wordless video an addressed album left in the queue", async () => {
    const last = refused({ media_group_id: "a", video: file() });
    const { result } = await handle({
      ...last,
      raw: { ...last.raw, osinara_series_addressed: true },
    });

    expect(result).not.toBeNull();
  });

  it.each(["", "   ", "\u00A0"])(
    "takes a caption of nothing (%j) for no words",
    async (caption) => {
      const repository = repositories();
      repository.hitl.authorizeReply.mockResolvedValue("authorized");
      const message = refused({ caption, photo: [file()] }, true);
      const { memoryContext, result } = await handle(message, false, repository);

      const note = "[фото, в этом чате не открывается]";
      expect(result?.replyText).toBe(note);
      expect(memoryContext).toHaveBeenCalledWith(expect.objectContaining({ query: note }));
    },
  );

  it("drops an invitation command in a caption before anything is journaled", async () => {
    const repository = repositories();
    repository.telegram.findGroup.mockResolvedValue(EXTERNAL_GROUP);
    const message = refused({ caption: `/start ${"a".repeat(32)}`, document: transcript });

    expect(
      await createTelegramMessageHandler(repository)(telegramContext().context, message),
    ).toBeNull();
    expect(repository.journal.record).not.toHaveBeenCalled();
  });

  it("goes on with a conversation by its caption", async () => {
    const { repository, result } = await handle(
      refused({ caption: "а щас видишь?", document: transcript }),
      true,
    );

    expect(result).not.toBeNull();
    expect(repository.groupContext.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ followUpWithoutAddress: true }),
    );
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ["a file", { document: transcript }, true],
    ["a photo", { photo: [file()] }, true],
    ["a voice", { voice: file({ duration: 3 }) }, true],
    ["a sticker", { sticker: file({ emoji: "😂" }) }, false],
    ["an animation", { animation: file() }, false],
    ["a video", { video: file({ duration: 3 }) }, false],
    ["a round video", { video_note: file({ duration: 3 }) }, false],
  ])("sent wordless in reply to Mia: %s", async (_case, content, starts) => {
    const { result } = await handle(refused(content, true), true);

    expect(result !== null).toBe(starts);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a file", { document: transcript }],
    ["a photo", { photo: [file()] }],
    ["a voice", { voice: file({ duration: 3 }) }],
    ["a sticker", { sticker: file({ emoji: "😂" }) }],
  ])(
    "stays passive when sent wordless to nobody, in the window too: %s",
    async (_case, content) => {
      const { repository, result } = await handle(refused(content), true);

      expect(result).toBeNull();
      expect(repository.followUps.answeredRecently).not.toHaveBeenCalled();
      expect(repository.memoryReview.observePassiveMessage).toHaveBeenCalledTimes(1);
    },
  );
});
