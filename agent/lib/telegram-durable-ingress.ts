/**
 * Durable Telegram ingress coordinator.
 *
 * Exports:
 * - `createTelegramDurableIngress`: verified Eve hook that persists before ACK and drains FIFO.
 * - `handleTelegramDurableIngress`: production hook with PostgreSQL and Groq dependencies.
 * - Application software-update callbacks complete before native Eve dispatch begins.
 * - A verified message clears the unreachable mark of its chat: whoever writes can be written to.
 * - An ephemeral message never enters a chat's queue: a whisper gets its own lane, the rest is dropped.
 */
import type {
  TelegramDrainContext,
  TelegramMessage,
  TelegramUpdate,
  TelegramVerifiedUpdateContext,
} from "eve/channels/telegram";
import { parseTelegramUpdate, telegramContinuationToken } from "eve/channels/telegram";
import { z } from "zod";

import {
  TELEGRAM_INGRESS_LEASE_MS,
  TELEGRAM_PRIVATE_BURST_MAX_WAIT_MS,
  TELEGRAM_PRIVATE_BURST_QUIET_MS,
} from "../config.js";
import { AppError, isAppError } from "./app-error.js";
import { transcribeTelegramVoice } from "./groq-voice-transcription.js";
import { telegramIngressMaxConcurrentDrains } from "./telegram-ingress-concurrency.js";
import type {
  TelegramIngressClaim,
  TelegramIngressRepository,
  TelegramMediaDecision,
} from "./telegram-ingress-contract.js";
import { sendTelegramFailureNotice } from "./telegram-failure-notice.js";
import { telegramIngressRepository } from "./telegram-ingress-repository.js";
import {
  classifyTelegramInboundMedia,
  isMessageAddressedToBot,
  telegramMessageText,
  type TelegramInboundMediaKind,
} from "./telegram-message-policy.js";
import { createTelegramVoiceAuthorizer } from "./telegram-voice-authorization.js";
import {
  continuesSeries,
  isSeriesEligible,
  TELEGRAM_SERIES_MAX_MESSAGES,
  type TelegramSeriesMarker,
  withSeriesAddressed,
  withSeriesMarker,
} from "./telegram-message-series.js";
import {
  pendingMessagesFromPayloads,
  TELEGRAM_PENDING_MESSAGES_MAX,
  type TelegramPendingMessage,
  withPendingMarker,
} from "./telegram-pending-messages.js";
import { telegramWhisperGate, type TelegramWhisperGate } from "./whisper/telegram-whisper-gate.js";
import { acceptTelegramEphemeralMessage } from "./whisper/telegram-whisper-ingress.js";
import {
  isTelegramEphemeralMessage,
  readTelegramWhisperMarker,
} from "./whisper/telegram-whisper.js";
import {
  normalizeRichMessage,
  richMediaBlocks,
  withoutRichMediaBlocks,
} from "./telegram-rich-message.js";
import { parseQueuedTelegramUpdate } from "./telegram-queued-update.js";
import { describeRefusedMedia, refusedMediaAsksNothing } from "./telegram-refused-media.js";
import { withTelegramUpdateMarker } from "./telegram-update-marker.js";
import type { TelegramPrivateBurstPolicy } from "./telegram-ingress-contract.js";
import { telegramRepository } from "./telegram-repository.js";
import {
  createVoiceFollowUpCheck,
  mayFollowUp,
  telegramFollowUpWindowRepository,
} from "./telegram-follow-up-window.js";
import { noteInboundTelegramMessage } from "./telegram-reachability/reachability-guard.js";
import { handleSoftwareUpdateCallback } from "./software-updates/callback.js";

const telegramUpdateIdSchema = z.union([
  z.number().int().nonnegative().safe(),
  z.string().regex(/^\d+$/),
]);
const telegramVoiceSchema = z.object({
  message: z
    .object({
      voice: z.object({
        file_id: z.string().min(1),
        file_size: z.number().int().positive().optional(),
        mime_type: z.string().min(1).optional(),
      }),
    })
    .passthrough(),
  update_id: telegramUpdateIdSchema,
});

interface EveSessionResult {
  getEventStream(options?: { startIndex?: number }): Promise<ReadableStream<{ type: string }>>;
  id: string;
}

interface DurableIngressDependencies {
  acceptMedia(
    message: Pick<TelegramMessage, "chat">,
    updateId: string,
    mediaKind: Exclude<TelegramInboundMediaKind, "none">,
    describable: boolean,
  ): Promise<TelegramMediaDecision>;
  authorizeVoice(message: Pick<TelegramMessage, "chat" | "from">): Promise<boolean>;
  botUsername: string;
  /** An unaddressed group voice inside the follow-up window is transcribed; absent, none is. */
  voiceFollowsUp?: (message: TelegramMessage) => Promise<boolean>;
  /** Quiet window before a private head is claimed; tests pass zero to claim at once. */
  privateBurst?: TelegramPrivateBurstPolicy;
  /**
   * Drain loops allowed at once. `claimNext` keeps every chat/topic FIFO on its own, so parallel
   * loops only stop one long turn from holding every other chat and every approval button.
   */
  maxConcurrentDrains?: number;
  /** Pause before a message whose session hook is not there yet goes back to the queue. */
  hookMissingRetryDelayMilliseconds?: number;
  handleSoftwareUpdateCallback(
    query: Extract<TelegramUpdate, { kind: "callback_query" }>["callbackQuery"],
  ): Promise<boolean>;
  leaseMilliseconds: number;
  /**
   * Records a message as proof that its chat reaches the bot and clears its unreachable mark
   * (migration 138). Never throws: a failed write must not refuse the update.
   */
  noteInboundMessage?(input: {
    chatId: string;
    message: Record<string, unknown>;
    updateId: string;
  }): Promise<void>;
  /**
   * Tells the person in a private chat that a message of theirs was not processed. Failure texts are
   * written for people; without this they only reached the log.
   */
  notifyFailure?(update: TelegramUpdate, failure: { code: string; message: string }): Promise<void>;
  repository: TelegramIngressRepository;
  transcribeVoice(input: { fileId: string; fileSize?: number; mimeType?: string }): Promise<string>;
  /**
   * Authorizes an ephemeral `/whisper` and answers it with a placeholder at once (Telegram allows
   * the reply within 15 seconds only). Without it every ephemeral message is dropped.
   */
  whisper?: TelegramWhisperGate;
}

interface TelegramDurableIngressHandler {
  (context: TelegramVerifiedUpdateContext): Promise<Response>;
  drain(context: TelegramDrainContext): Promise<Response>;
}

const LEASE_HEARTBEAT_DIVISOR = 3;
const CAPTIONLESS_ATTACHMENT_MODEL_TEXT = "Пользователь отправил файл без подписи.";

function updateId(raw: Record<string, unknown>): string {
  const parsed = telegramUpdateIdSchema.safeParse(raw.update_id);
  if (!parsed.success) {
    throw new AppError(
      "AGENT_TELEGRAM_UPDATE_ID_INVALID",
      "Telegram передал некорректный идентификатор обновления. Проверьте журнал интеграции",
    );
  }
  return String(parsed.data);
}

function queueKey(update: TelegramUpdate): string {
  if (update.kind === "callback_query" && !update.callbackQuery.message) {
    return `telegram:callback:${update.callbackQuery.id}`;
  }
  const message = update.kind === "message" ? update.message : update.callbackQuery.message!;

  // One FIFO per chat/topic is stricter than Eve's reply branches and avoids cross-anchor races.
  return telegramContinuationToken({
    chatId: message.chat.id,
    messageThreadId: message.messageThreadId,
  });
}

function voiceMetadata(raw: Record<string, unknown>) {
  const parsed = telegramVoiceSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const voice = parsed.data.message.voice;
  return {
    fileId: voice.file_id,
    ...(voice.file_size === undefined ? {} : { fileSize: voice.file_size }),
    ...(voice.mime_type === undefined ? {} : { mimeType: voice.mime_type }),
  };
}

const DEFAULT_MAX_CONCURRENT_DRAINS = 3;
// Load run, 3 October 2026: when the Workflow queue lagged, a chat's next message reached a session
// whose hook did not exist yet and Eve refused it before delivery; ten tries two seconds apart cover
// that lag, a session that never gets its hook still fails the message as before.
const HOOK_MISSING_MAX_ATTEMPTS = 10;
const DEFAULT_HOOK_MISSING_RETRY_DELAY_MILLISECONDS = 2_000;

function isHookMissing(error: unknown): boolean {
  return error instanceof Error && error.name === "HookNotFoundError";
}

async function waitForSessionBoundary(
  session: EveSessionResult,
  startIndex: number,
  options: {
    /** Whether the Eve session still has unanswered prompts after the delivered answer. */
    hasPendingApprovals?: () => Promise<boolean>;
    updateId: string;
  },
): Promise<{ nextEventIndex: number; sessionFailed: boolean }> {
  const stream = await session.getEventStream({ startIndex });
  const reader = stream.getReader();
  let reachedBoundary = false;
  let sessionFailed = false;
  let nextEventIndex = startIndex;
  try {
    while (true) {
      const event = await reader.read();
      if (event.done) break;
      nextEventIndex += 1;
      if (
        event.value.type === "session.waiting" ||
        event.value.type === "session.completed" ||
        event.value.type === "session.failed"
      ) {
        reachedBoundary = true;
        sessionFailed = event.value.type === "session.failed";
        break;
      }
      if (
        event.value.type === "approval.settled" &&
        options.hasPendingApprovals !== undefined &&
        (await options.hasPendingApprovals())
      ) {
        // Eve resumes a parked step only once every prompt of the session is answered, and the
        // remaining answers can arrive only through this drain. This delivery is complete.
        console.info(
          JSON.stringify({
            code: "AGENT_TELEGRAM_APPROVAL_BATCH_PENDING",
            sessionId: session.id,
            updateId: options.updateId,
          }),
        );
        reachedBoundary = true;
        break;
      }
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  if (!reachedBoundary) {
    throw new AppError(
      "AGENT_TELEGRAM_SESSION_BOUNDARY_MISSING",
      "Eve завершил поток без подтверждения состояния сессии Telegram",
    );
  }
  return { nextEventIndex, sessionFailed };
}

/** A caption calls Mia as a text does: an album is often addressed only in its first caption. */
function addressedByTextOrCaption(message: TelegramMessage, botUsername: string): boolean {
  return (
    !refusedMediaAsksNothing(message) &&
    isMessageAddressedToBot({ ...message, text: telegramMessageText(message) }, botUsername)
  );
}

function withCaptionlessAttachmentText(update: TelegramUpdate): TelegramUpdate {
  if (
    update.kind !== "message" ||
    update.message.attachments.length === 0 ||
    update.message.text.trim() ||
    update.message.caption.trim()
  ) {
    return update;
  }

  // Eve no longer forwards persisted bytes to the text-only primary model. Keep its final user
  // message non-empty while describing only the verified event, not inventing a file request.
  return {
    ...update,
    message: {
      ...update.message,
      text: CAPTIONLESS_ATTACHMENT_MODEL_TEXT,
    },
  };
}

function withTranscript(
  payload: Record<string, unknown>,
  transcript: string,
): Record<string, unknown> {
  const cloned = structuredClone(payload);
  const message = cloned.message;
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    throw new AppError(
      "AGENT_TELEGRAM_VOICE_INVALID",
      "Telegram передал неполные данные голосового сообщения. Запишите и отправьте его заново",
    );
  }
  (message as Record<string, unknown>).text = transcript;
  return cloned;
}

// The claim reads the clock after the timer fires; this margin keeps it past the ready moment.
const HELD_CHAT_WAKE_MARGIN_MS = 50;

export function createTelegramDurableIngress(dependencies: DurableIngressDependencies) {
  const privateBurst = dependencies.privateBurst ?? {
    maxWaitMilliseconds: TELEGRAM_PRIVATE_BURST_MAX_WAIT_MS,
    quietMilliseconds: TELEGRAM_PRIVATE_BURST_QUIET_MS,
  };
  const activeDrains = new Set<Promise<void>>();
  const maxConcurrentDrains = dependencies.maxConcurrentDrains ?? DEFAULT_MAX_CONCURRENT_DRAINS;

  async function maintainLease(
    updateId: string,
    leaseToken: string,
    signal: AbortSignal,
  ): Promise<void> {
    const heartbeatMilliseconds = Math.floor(
      dependencies.leaseMilliseconds / LEASE_HEARTBEAT_DIVISOR,
    );
    while (!signal.aborted) {
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, heartbeatMilliseconds);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timeout);
            resolve();
          },
          { once: true },
        );
      });
      if (signal.aborted) return;
      await dependencies.repository.renewLease(
        updateId,
        leaseToken,
        dependencies.leaseMilliseconds,
      );
    }
  }

  // Leases alive at the first drain of this process were held by a predecessor that died
  // mid-turn; releasing them once lets the affected chats resume in seconds instead of waiting
  // out the full lease. A redispatched update is deduplicated by the journal, so no turn repeats.
  let staleLeasesReleased = false;

  // A lost lease means another drain owns the message; anything else is the person's to know.
  async function notifyFailure(
    failed: TelegramIngressClaim,
    failure: { code: string; message: string },
  ): Promise<void> {
    if (!dependencies.notifyFailure || failure.code === "AGENT_TELEGRAM_LEASE_LOST") return;
    const update = parseTelegramUpdate(failed.payload);
    // A private chat and a whisper's placeholder are seen by the author alone; a group never is.
    if (
      update?.kind !== "message" ||
      (update.message.chat.type !== "private" &&
        readTelegramWhisperMarker(update.message.raw) === null)
    )
      return;
    try {
      await dependencies.notifyFailure(update, failure);
    } catch (error) {
      console.error(
        JSON.stringify({
          code: "AGENT_TELEGRAM_FAILURE_NOTICE_FAILED",
          error: error instanceof Error ? error.message : String(error),
          updateId: failed.updateId,
        }),
      );
    }
  }

  type LeasedUpdate = { claim: TelegramIngressClaim; update: TelegramUpdate };

  // A run of consecutive messages from the author of `head` is leased together so one turn can
  // answer it; anything else stays in the queue and forms the next claim.
  async function claimSeriesFollowers(
    head: TelegramIngressClaim,
    update: TelegramUpdate,
  ): Promise<LeasedUpdate[]> {
    if (!isSeriesEligible(update, dependencies.botUsername) || update.kind !== "message") return [];
    if (await dependencies.repository.hasPendingApprovalsInChat(update.message.chat.id)) return [];
    const followers = await dependencies.repository.claimFollowing({
      accept: (payload) => {
        const candidate = parseQueuedTelegramUpdate(payload);
        return candidate !== null && continuesSeries(update, candidate, dependencies.botUsername);
      },
      afterUpdateId: head.updateId,
      albumQuietMilliseconds: privateBurst.quietMilliseconds,
      leaseMilliseconds: dependencies.leaseMilliseconds,
      limit: TELEGRAM_SERIES_MAX_MESSAGES - 1,
      queueId: head.queueId,
    });
    return followers.map((claim) => {
      const parsed = parseQueuedTelegramUpdate(claim.payload);
      if (!parsed) {
        throw new AppError(
          "AGENT_TELEGRAM_PAYLOAD_INVALID",
          "Не удалось подготовить сообщение серии для обработки",
        );
      }
      return { claim, update: parsed };
    });
  }

  function seriesMarker(
    series: readonly LeasedUpdate[],
    index: number,
  ): TelegramSeriesMarker | null {
    if (series.length === 1) return null;
    if (index < series.length - 1) return { role: "context" };
    const messages = series.map((item) => (item.update as { message: TelegramMessage }).message);
    return {
      addressed: series.some(
        (item, index) =>
          item.claim.seriesAddressed ||
          addressedByTextOrCaption(messages[index]!, dependencies.botUsername),
      ),
      followsUp: messages.some((message) => mayFollowUp(message, dependencies.botUsername)),
      // The ordinary turn checks these against messages a running turn already showed to the model.
      earlierUpdateIds: series.slice(0, -1).map((item) => item.claim.updateId),
      role: "current",
      telegramMessageIds: messages.slice(0, -1).map((message) => message.messageId),
      words: messages
        .map((message) => telegramMessageText(message).trim())
        .filter(Boolean)
        .join("\n"),
    };
  }

  async function drain(dispatch: TelegramVerifiedUpdateContext["dispatch"]): Promise<void> {
    if (!staleLeasesReleased) {
      staleLeasesReleased = true;
      const released = await dependencies.repository.releaseStaleLeases();
      if (released > 0) {
        console.warn(JSON.stringify({ code: "AGENT_TELEGRAM_INGRESS_LEASES_RELEASED", released }));
      }
    }
    while (true) {
      const claim = await dependencies.repository.claimNext(
        dependencies.leaseMilliseconds,
        privateBurst,
      );
      if (!claim) {
        // A private chat still receiving a burst, or a group whose album is arriving, is held:
        // sleep until it is ready instead of leaving its reply to the next poll of the worker.
        const wait = await dependencies.repository.heldChatReadyIn?.(privateBurst);
        if (wait !== null && wait !== undefined && wait <= privateBurst.maxWaitMilliseconds) {
          await new Promise((resolve) => setTimeout(resolve, wait + HELD_CHAT_WAKE_MARGIN_MS));
          continue;
        }
        return;
      }
      // One heartbeat per leased update, stopped right before that update's terminal transition:
      // a heartbeat that outlived its completed series member kept renewing a released lease,
      // failed after the next tick, and that failure sank the whole series minutes later.
      const heartbeatControllers = new Map<string, AbortController>();
      let heartbeatError: unknown;
      const heartbeats: Promise<void>[] = [];
      const startHeartbeat = (leased: TelegramIngressClaim): void => {
        const controller = new AbortController();
        heartbeatControllers.set(leased.updateId, controller);
        heartbeats.push(
          maintainLease(leased.updateId, leased.leaseToken, controller.signal).catch(
            (error: unknown) => {
              heartbeatError = error;
            },
          ),
        );
      };
      const stopHeartbeat = (updateId: string): void => {
        heartbeatControllers.get(updateId)?.abort();
        heartbeatControllers.delete(updateId);
      };
      startHeartbeat(claim);
      // Every leased update that has not reached a terminal state yet, in queue order.
      const pending: TelegramIngressClaim[] = [claim];

      async function dispatchLeased(
        leased: TelegramIngressClaim,
        update: TelegramUpdate,
        marker: TelegramSeriesMarker | null,
        pendingAfter: readonly TelegramPendingMessage[],
      ): Promise<void> {
        await dependencies.repository.beginDispatch(leased.updateId, leased.leaseToken);
        // The turn learns its own update id: messages queued after it can then be shown to it.
        const stamped =
          update.kind === "message"
            ? withTelegramUpdateMarker(
                leased.seriesAddressed ? withSeriesAddressed(update) : update,
                leased.updateId,
              )
            : update;
        const marked =
          marker !== null && stamped.kind === "message"
            ? withSeriesMarker(stamped, marker)
            : stamped;
        // The turn sees what the chat said after its message: otherwise it answered a snapshot
        // the conversation had already moved past, and two bots went in circles.
        const outbound =
          pendingAfter.length > 0 && marked.kind === "message"
            ? withPendingMarker(marked, pendingAfter)
            : marked;
        const session = (await dispatch(withCaptionlessAttachmentText(outbound))) as
          EveSessionResult | null | undefined;
        if (!session) {
          stopHeartbeat(leased.updateId);
          await dependencies.repository.complete(leased.updateId, leased.leaseToken);
          return;
        }
        // The durable cursor excludes every event from earlier turns of a reused Eve session.
        const streamCursor = await dependencies.repository.sessionEventStreamCursor(session.id);
        const { nextEventIndex, sessionFailed } = await waitForSessionBoundary(
          session,
          streamCursor,
          {
            ...(update.kind === "callback_query"
              ? {
                  hasPendingApprovals: () =>
                    dependencies.repository.hasPendingApprovals(session.id),
                }
              : {}),
            updateId: leased.updateId,
          },
        );
        if (heartbeatError) throw heartbeatError;
        stopHeartbeat(leased.updateId);
        await dependencies.repository.completeWithSession(
          leased.updateId,
          leased.leaseToken,
          session.id,
          nextEventIndex,
        );
        // A session that failed outright may end before any turn told the author; in a group that
        // stays silent, but a whisper's placeholder is the author's alone and would keep «Думаю…».
        if (
          sessionFailed &&
          update.kind === "message" &&
          readTelegramWhisperMarker(update.message.raw)
        ) {
          await notifyFailure(leased, {
            code: "AGENT_TELEGRAM_SESSION_FAILED",
            message: "Не получилось ответить: разговор прервался из-за сбоя. Спросите ещё раз",
          });
        }
      }

      try {
        let payload = claim.payload;
        // Rich messages (Bot API 10.1) carry their text in blocks, a shared location its
        // coordinates in `raw.location`; Eve reads only `text`.
        let update = parseQueuedTelegramUpdate(payload);
        if (!update) {
          await dependencies.repository.complete(claim.updateId, claim.leaseToken);
          pending.shift();
          continue;
        }

        // Application update decisions are durable DB transitions and never enter an Eve session.
        if (
          update.kind === "callback_query" &&
          (await dependencies.handleSoftwareUpdateCallback(update.callbackQuery))
        ) {
          await dependencies.repository.complete(claim.updateId, claim.leaseToken);
          pending.shift();
          continue;
        }

        if (
          claim.voice &&
          update.kind === "message" &&
          (addressedByTextOrCaption(update.message, dependencies.botUsername) ||
            (await dependencies.voiceFollowsUp?.(update.message)) === true)
        ) {
          const authorized = await dependencies.authorizeVoice(update.message);
          if (authorized) {
            if (!claim.transcript) {
              await dependencies.repository.beginVoiceTranscription(
                claim.updateId,
                claim.leaseToken,
              );
            }
            const transcript =
              claim.transcript ?? (await dependencies.transcribeVoice(claim.voice)).trim();
            if (!transcript) {
              throw new AppError(
                "AGENT_VOICE_TRANSCRIPT_EMPTY",
                "В голосовом сообщении не удалось распознать речь. Запишите его ещё раз",
              );
            }
            if (!claim.transcript) {
              await dependencies.repository.saveVoiceTranscript(
                claim.updateId,
                claim.leaseToken,
                transcript,
              );
            }
            payload = withTranscript(payload, transcript);
            update = parseQueuedTelegramUpdate(payload);
            if (!update) {
              throw new AppError(
                "AGENT_TELEGRAM_PAYLOAD_INVALID",
                "Не удалось подготовить голосовое сообщение для обработки",
              );
            }
          }
        }

        const series: LeasedUpdate[] = [{ claim, update }];
        for (const follower of await claimSeriesFollowers(claim, update)) {
          series.push(follower);
          pending.push(follower.claim);
          startHeartbeat(follower.claim);
        }
        const markers = series.map((_, index) => seriesMarker(series, index));
        const current = markers[markers.length - 1];
        if (series.length > 1) {
          console.info(
            JSON.stringify({
              code: "AGENT_TELEGRAM_SERIES_CLAIMED",
              messages: series.length,
              updateIds: series.map((item) => item.claim.updateId),
            }),
          );
        }
        // First, before anything else can fail: a member a failure or a restart returns to the
        // queue must stay addressed without the caption that called Mia.
        if (current?.role === "current" && current.addressed) {
          await dependencies.repository.markSeriesAddressed(
            series.map((item) => item.claim.updateId),
          );
        }
        const tail = series[series.length - 1]!;
        const pendingAfter =
          tail.update.kind === "message"
            ? pendingMessagesFromPayloads(
                await dependencies.repository.listPendingAfter({
                  afterUpdateId: tail.claim.updateId,
                  limit: TELEGRAM_PENDING_MESSAGES_MAX,
                  queueId: tail.claim.queueId,
                }),
              )
            : [];
        for (let index = 0; index < series.length; index += 1) {
          const item = series[index]!;
          const last = index === series.length - 1;
          await dispatchLeased(
            item.claim,
            item.update,
            markers[index] ?? null,
            last ? pendingAfter : [],
          );
          pending.shift();
        }
      } catch (error) {
        const failure = {
          code: isAppError(error) ? error.code : "AGENT_TELEGRAM_INGRESS_FAILED",
          message: isAppError(error)
            ? error.message
            : "AGENT_TELEGRAM_INGRESS_FAILED: Не удалось обработать сообщение Telegram",
        };
        console.error(
          JSON.stringify({
            code: failure.code,
            error: error instanceof Error ? error.message : String(error),
            updateId: pending[0]?.updateId ?? claim.updateId,
            ...(pending.length > 1
              ? { seriesUpdateIds: pending.map((item) => item.updateId) }
              : {}),
          }),
        );
        // Only the message being prepared or dispatched failed; the rest of its series never reached
        // Eve and goes back to the queue (2 October 2026: two fresh messages failed with a head
        // whose interrupted dispatch was refused as possibly double).
        const [failed, ...untouched] = pending;
        const retryUndelivered =
          failed !== undefined &&
          isHookMissing(error) &&
          failed.attemptCount < HOOK_MISSING_MAX_ATTEMPTS;
        if (failed && retryUndelivered) {
          stopHeartbeat(failed.updateId);
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              dependencies.hookMissingRetryDelayMilliseconds ??
                DEFAULT_HOOK_MISSING_RETRY_DELAY_MILLISECONDS,
            ),
          );
          await dependencies.repository.releaseUndelivered(failed.updateId, failed.leaseToken, {
            code: "AGENT_TELEGRAM_SESSION_HOOK_PENDING",
            message: "Сессия ещё не готова принять сообщение; оно вернулось в очередь",
          });
        } else if (failed) {
          stopHeartbeat(failed.updateId);
          await dependencies.repository.fail(failed.updateId, failed.leaseToken, failure);
          await notifyFailure(failed, failure);
        }
        for (const leased of untouched) {
          stopHeartbeat(leased.updateId);
          await dependencies.repository.release(leased.updateId, leased.leaseToken, {
            code: "AGENT_TELEGRAM_SERIES_RETURNED",
            message: "Сообщение вернулось в очередь: предыдущее сообщение серии не обработано",
          });
        }
        if (!retryUndelivered) throw error;
      } finally {
        for (const controller of heartbeatControllers.values()) controller.abort();
        await Promise.all(heartbeats);
      }
    }
  }

  function scheduleDrain(context: TelegramDrainContext): void {
    // Each trigger adds at most one loop; a loop ends when no claimable update remains.
    if (activeDrains.size < maxConcurrentDrains) {
      const scheduled: Promise<void> = drain(context.dispatch).finally(() => {
        activeDrains.delete(scheduled);
      });
      activeDrains.add(scheduled);
    }
    for (const running of activeDrains) context.waitUntil(running);
  }

  const handleVerifiedUpdate = async function handleVerifiedUpdate(
    context: TelegramVerifiedUpdateContext,
  ): Promise<Response> {
    const incomingUpdateId = updateId(context.raw);
    // A rich message is read as text with its one photo or document lifted, so a channel post
    // forwarded into a group meets the same media gate as a photo or file message instead of
    // being refused as a whole.
    const update = normalizeRichMessage(context.update);
    // An ephemeral message (`message_id` 0) never reaches the chat's queue or journal: a whisper
    // goes to its own lane with the placeholder already sent, anything else is dropped.
    if (update.kind === "message" && isTelegramEphemeralMessage(update.message.raw)) {
      await dependencies.noteInboundMessage?.({
        chatId: update.message.chat.id,
        message: update.message.raw,
        updateId: incomingUpdateId,
      });
      const accepted = await acceptTelegramEphemeralMessage({
        enqueue: (input) => dependencies.repository.enqueue(input),
        gate: dependencies.whisper,
        message: update.message,
        raw: context.raw,
        updateId: incomingUpdateId,
      });
      if (accepted === "queued") scheduleDrain(context);
      return new Response("ok");
    }
    const mediaKind =
      update.kind === "message" ? classifyTelegramInboundMedia(update.message) : "none";
    // A rich post passes as text when no one file was lifted from it; what it carries meets the
    // gate too, so a group that may not read it learns that something came.
    const gateKind =
      mediaKind === "none" &&
      update.kind === "message" &&
      richMediaBlocks(update.message.raw).length > 0
        ? "unsupported_media"
        : mediaKind;
    // What reaches the chat when the file may not: the words and a note of what came.
    const described = gateKind === "none" ? null : describeRefusedMedia(context.raw);
    // External media is acknowledged before durable storage, download, transcription, or Eve dispatch.
    const decision =
      update.kind === "message" && gateKind !== "none"
        ? await dependencies.acceptMedia(
            update.message,
            incomingUpdateId,
            gateKind,
            described !== null,
          )
        : "accepted";
    // Even a refused file proves the chat still reaches the bot; a button press is not recorded.
    if (update.kind === "message") {
      await dependencies.noteInboundMessage?.({
        chatId: update.message.chat.id,
        message: update.message.raw,
        updateId: incomingUpdateId,
      });
    }
    let payload: Record<string, unknown> = context.raw;
    if (decision === "described" && described !== null) {
      payload = described;
    } else if (decision !== "accepted") {
      return new Response("ok");
    } else if (update.kind === "message" && mediaKind === "none") {
      // A rich post that lifted nothing (two files, a video) is text for the chat: its file
      // references are dropped from the stored update too, so nothing can read them later.
      payload = withoutRichMediaBlocks(payload);
    }
    // Read from what is stored: a refused voice has no file left to transcribe.
    const voice = voiceMetadata(payload);
    await dependencies.repository.enqueue({
      continuationKey: queueKey(update),
      payload,
      updateId: incomingUpdateId,
      ...(voice ? { voice } : {}),
    });
    scheduleDrain(context);
    return new Response("ok");
  };

  // The private poller uses the same native dispatcher without creating a synthetic update.
  handleVerifiedUpdate.drain = async (context: TelegramDrainContext): Promise<Response> => {
    scheduleDrain(context);
    return new Response("ok");
  };
  return handleVerifiedUpdate as TelegramDurableIngressHandler;
}

const authorizeTelegramVoice = createTelegramVoiceAuthorizer(telegramRepository);

export const handleTelegramDurableIngress = createTelegramDurableIngress({
  acceptMedia(message, incomingUpdateId, mediaKind, describable) {
    return telegramIngressRepository.acceptMedia({
      chatId: message.chat.id,
      chatType: message.chat.type,
      describable,
      mediaKind,
      updateId: incomingUpdateId,
    });
  },
  authorizeVoice: authorizeTelegramVoice,
  botUsername: process.env.TELEGRAM_BOT_USERNAME as string,
  handleSoftwareUpdateCallback,
  leaseMilliseconds: TELEGRAM_INGRESS_LEASE_MS,
  maxConcurrentDrains: telegramIngressMaxConcurrentDrains(),
  noteInboundMessage: noteInboundTelegramMessage,
  notifyFailure: sendTelegramFailureNotice,
  repository: telegramIngressRepository,
  transcribeVoice: transcribeTelegramVoice,
  voiceFollowsUp: createVoiceFollowUpCheck({
    botUsername: process.env.TELEGRAM_BOT_USERNAME as string,
    groups: telegramRepository,
    window: telegramFollowUpWindowRepository,
  }),
  whisper: telegramWhisperGate,
});
