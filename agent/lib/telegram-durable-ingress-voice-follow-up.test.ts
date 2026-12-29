/**
 * Voice in the follow-up window (plan 2026-12-08-product-fixes).
 *
 * Constructs covered:
 * - `createTelegramDurableIngress`: an unaddressed group voice is transcribed only when the
 *   follow-up check admits it and voice authorization still passes; otherwise Groq is never called.
 */
import { parseTelegramUpdate } from "eve/channels/telegram";
import type { TelegramVerifiedUpdateContext } from "eve/channels/telegram";
import { describe, expect, it, vi } from "vitest";

import type { TelegramIngressRepository } from "./telegram-ingress-contract.js";
import { createTelegramDurableIngress } from "./telegram-durable-ingress.js";

function groupVoice(): Record<string, unknown> {
  return {
    message: {
      chat: { id: -1001, title: "Семья", type: "supergroup" },
      date: 1_700_000_000,
      from: { first_name: "Анна", id: 101, is_bot: false },
      message_id: 77,
      voice: { file_id: "voice-file-1", file_size: 512, mime_type: "audio/ogg" },
    },
    update_id: 1001,
  };
}

function storage(): TelegramIngressRepository {
  const claim = {
    attemptCount: 1,
    deliveryContinuationKey: "-1001::",
    ingressContinuationKey: "-1001::",
    leaseExpiresAt: new Date(Date.now() + 60_000),
    leaseToken: "123e4567-e89b-42d3-a456-426614174000",
    payload: groupVoice(),
    queueId: "123e4567-e89b-42d3-a456-426614174001",
    transcript: null,
    updateId: "1001",
    voice: { fileId: "voice-file-1", fileSize: 512, mimeType: "audio/ogg" },
  };
  return {
    acceptMedia: vi.fn().mockResolvedValue("accepted"),
    beginDispatch: vi.fn(),
    beginVoiceTranscription: vi.fn().mockResolvedValue("started"),
    claimFollowing: vi.fn().mockResolvedValue([]),
    claimNext: vi.fn().mockResolvedValueOnce(claim).mockResolvedValueOnce(null),
    complete: vi.fn(),
    completeWithSession: vi.fn(),
    enqueue: vi.fn().mockResolvedValue("inserted"),
    fail: vi.fn(),
    hasPendingApprovals: vi.fn().mockResolvedValue(false),
    hasPendingApprovalsInChat: vi.fn().mockResolvedValue(false),
    listPendingAfter: vi.fn().mockResolvedValue([]),
    markSeriesAddressed: vi.fn(),
    rekeyQueue: vi.fn(),
    release: vi.fn(),
    releaseStaleLeases: vi.fn().mockResolvedValue(0),
    releaseUndelivered: vi.fn(),
    renewLease: vi.fn(),
    sessionEventStreamCursor: vi.fn().mockResolvedValue(0),
    saveVoiceTranscript: vi.fn(),
  };
}

async function drain(followsUp: boolean, authorized = true) {
  const transcribeVoice = vi.fn().mockResolvedValue("а без яиц можно?");
  const voiceFollowsUp = vi.fn().mockResolvedValue(followsUp);
  const raw = groupVoice();
  const update = parseTelegramUpdate(raw);
  if (!update) throw new Error("AGENT_TEST_TELEGRAM_UPDATE_INVALID: Не создано обновление");
  let background: Promise<unknown> | undefined;
  const handle = createTelegramDurableIngress({
    acceptMedia: vi.fn().mockResolvedValue("accepted"),
    authorizeVoice: vi.fn().mockResolvedValue(authorized),
    botUsername: "osinara_bot",
    handleSoftwareUpdateCallback: vi.fn().mockResolvedValue(false),
    leaseMilliseconds: 60_000,
    repository: storage(),
    transcribeVoice,
    voiceFollowsUp,
  });
  await handle({
    dispatch: vi.fn().mockResolvedValue(null),
    raw,
    update,
    waitUntil(task) {
      background = task;
    },
  } as TelegramVerifiedUpdateContext);
  await background;
  return { transcribeVoice, voiceFollowsUp };
}

describe("voice in the follow-up window", () => {
  it("transcribes an unaddressed group voice that follows Mia's answer", async () => {
    const { transcribeVoice, voiceFollowsUp } = await drain(true);

    expect(voiceFollowsUp).toHaveBeenCalledTimes(1);
    expect(transcribeVoice).toHaveBeenCalledTimes(1);
  });

  it("leaves an unaddressed group voice outside the window untranscribed", async () => {
    const { transcribeVoice } = await drain(false);

    expect(transcribeVoice).not.toHaveBeenCalled();
  });

  it("still asks voice authorization: a group where Groq is not allowed stays untranscribed", async () => {
    const { transcribeVoice } = await drain(true, false);

    expect(transcribeVoice).not.toHaveBeenCalled();
  });
});
