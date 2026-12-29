/**
 * A message whose attachment an external group may not read, at the ingress (plan
 * 2026-12-29-refused-media-note).
 *
 * Constructs covered:
 * - The update is queued with its caption and a note of what came, without the file: no `file_id`
 *   is stored, a voice is neither downloaded nor transcribed.
 * - A rich post keeps its text and gets the same note, whatever else it carries.
 * - An update that would still name a file after that, or a service event, is dropped as before.
 */
import type { TelegramVerifiedUpdateContext } from "eve/channels/telegram";
import { parseTelegramUpdate } from "eve/channels/telegram";
import { describe, expect, it, vi } from "vitest";

import { createTelegramDurableIngress } from "./telegram-durable-ingress.js";
import type { TelegramIngressRepository } from "./telegram-ingress-contract.js";

function groupUpdate(message: Record<string, unknown>) {
  return {
    message: {
      chat: { id: -1_001_234_567_890, title: "Чат", type: "supergroup" },
      date: 1_798_545_279,
      from: { first_name: "Пух", id: 101, is_bot: false },
      message_id: 166_817,
      ...message,
    },
    update_id: 85_000_001,
  };
}

/** Sends one update of a group without the right to its file and returns what was queued. */
async function refused(
  message: Record<string, unknown>,
  decision: "accepted" | "described" | "dropped" = "described",
) {
  const raw = groupUpdate(message);
  const update = parseTelegramUpdate(raw);
  if (update?.kind !== "message") throw new Error("AGENT_TEST_TELEGRAM_UPDATE_INVALID");
  const enqueue = vi.fn<TelegramIngressRepository["enqueue"]>().mockResolvedValue("inserted");
  const acceptMedia = vi.fn().mockResolvedValue(decision);
  const transcribeVoice = vi.fn();
  const handle = createTelegramDurableIngress({
    acceptMedia,
    authorizeVoice: vi.fn(),
    botUsername: "osinara_bot",
    handleSoftwareUpdateCallback: vi.fn().mockResolvedValue(false),
    leaseMilliseconds: 60_000,
    repository: {
      claimNext: vi.fn().mockResolvedValue(null),
      enqueue,
      heldChatReadyIn: vi.fn().mockResolvedValue(null),
      releaseStaleLeases: vi.fn().mockResolvedValue(0),
    } as unknown as TelegramIngressRepository,
    transcribeVoice,
  });
  const response = await handle({
    dispatch: vi.fn(),
    raw,
    update,
    waitUntil: vi.fn(),
  } as unknown as TelegramVerifiedUpdateContext);
  expect(response.status).toBe(200);
  expect(transcribeVoice).not.toHaveBeenCalled();
  return { acceptMedia, queued: enqueue.mock.calls[0]?.[0] };
}

describe("external media without the right, at the ingress", () => {
  // 29 December 2026: this update was dropped whole, and Mia answered that no file had come.
  it("queues the caption and a note of the file, without the file", async () => {
    const { acceptMedia, queued } = await refused({
      caption: "а щас видишь? борис, тебя тоже касается",
      document: {
        file_id: "doc-secret-id",
        file_name: "meeting_transcript.md",
        file_size: 206_544,
        file_unique_id: "doc-unique",
        mime_type: "text/markdown",
      },
    });

    expect(acceptMedia).toHaveBeenCalledWith(
      expect.anything(),
      "85000001",
      "text_document_candidate",
      true,
    );
    expect(queued?.payload).toMatchObject({
      message: {
        caption: "а щас видишь? борис, тебя тоже касается",
        osinara_refused_media: {
          kind: "document",
          note: "[файл meeting_transcript.md, 202 КБ, в этом чате не открывается]",
        },
      },
    });
    expect(JSON.stringify(queued)).not.toContain("doc-");
  });

  it("queues a voice as a note only, with nothing to download or transcribe", async () => {
    const { queued } = await refused({
      voice: { duration: 34, file_id: "voice-1", file_size: 900, mime_type: "audio/ogg" },
    });

    expect(queued).toBeDefined();
    expect(queued).not.toHaveProperty("voice");
    expect(queued?.payload).toMatchObject({
      message: {
        osinara_refused_media: {
          kind: "voice",
          note: "[голосовое, 0:34, в этом чате не открывается]",
        },
      },
    });
    expect(JSON.stringify(queued)).not.toContain("voice-1");
  });

  it("keeps the text of a rich post with a video inside and a voice beside it", async () => {
    const { queued } = await refused({
      rich_message: {
        blocks: [
          { type: "video", video: { file_id: "v1" } },
          { text: "пост с видео", type: "paragraph" },
        ],
      },
      voice: { duration: 3, file_id: "voice-1", mime_type: "audio/ogg" },
    });

    expect(queued?.payload).toMatchObject({
      message: { rich_message: { blocks: [{ text: "пост с видео", type: "paragraph" }] } },
    });
    expect(JSON.stringify(queued)).not.toContain("file_id");
  });

  // Nothing is lifted from these posts, so they used to pass as plain text without a word about
  // what they carried (review of 29 December 2026).
  it("leaves a note of a video inside a rich post with words", async () => {
    const { acceptMedia, queued } = await refused({
      rich_message: {
        blocks: [{ caption: { text: "Мия, что тут?" }, type: "video", video: { file_id: "v1" } }],
      },
    });

    expect(acceptMedia.mock.calls[0]?.[2]).toBe("unsupported_media");
    expect(queued?.payload).toMatchObject({
      message: {
        osinara_refused_media: { kind: "video", note: "[видео, в этом чате не открывается]" },
        rich_message: { blocks: [{ text: "Мия, что тут?", type: "paragraph" }] },
      },
    });
  });

  it("drops the words with the file where the gate keeps nothing", async () => {
    const { queued } = await refused({ caption: "секрет", photo: [{ file_id: "p1" }] }, "dropped");

    expect(queued).toBeUndefined();
  });

  it.each([
    ["a changed chat photo", { new_chat_photo: [{ file_id: "p1", height: 1, width: 1 }] }],
    ["a gift", { gift: { gift: { sticker: { file_id: "g1" } } } }],
    [
      "a file in a field nobody knows yet",
      {
        future_media: { file_id: "f1" },
        sticker: { emoji: "😂", file_id: "s1" },
      },
    ],
  ])("still drops %s", async (_case, message) => {
    const { acceptMedia, queued } = await refused(message, "dropped");

    expect(acceptMedia.mock.calls[0]?.[3]).toBe(false);
    expect(queued).toBeUndefined();
  });
});
