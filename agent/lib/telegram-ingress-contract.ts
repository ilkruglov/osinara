/**
 * Durable Telegram ingress contracts and boundary validation.
 *
 * Exports:
 * - `TelegramIngressRepository`: persistence operations required by a future Eve ingress bridge.
 * - `TelegramIngressClaim`: one lease-protected FIFO item.
 * - `ClaimRow` and `mapTelegramIngressClaim`: PostgreSQL row normalization.
 * - Validation helpers: fail-fast checks for update ids, leases, failures, and enqueue payloads.
 */
import { AppError } from "./app-error.js";
import type { TelegramInboundMediaKind } from "./telegram-message-policy.js";
import { UUID_PATTERN } from "./tool-input-validation.js";

const POSTGRES_BIGINT_MAX = 9_223_372_036_854_775_807n;

export interface TelegramIngressVoice {
  fileId: string;
  fileSize?: number;
  mimeType?: string;
}

export interface EnqueueTelegramUpdateInput {
  continuationKey: string;
  payload: Record<string, unknown>;
  updateId: string;
  voice?: TelegramIngressVoice;
}

export interface TelegramIngressFailure {
  code: string;
  message: string;
}

export interface TelegramIngressClaim {
  attemptCount: number;
  deliveryContinuationKey: string;
  ingressContinuationKey: string;
  leaseExpiresAt: Date;
  leaseToken: string;
  payload: Record<string, unknown>;
  queueId: string;
  /** A series this update belongs to called Mia (`markSeriesAddressed`). */
  seriesAddressed: boolean;
  transcript: string | null;
  updateId: string;
  voice: TelegramIngressVoice | null;
}

export interface TelegramPrivateBurstPolicy {
  /** A steady stream is claimed once this long has passed since the head arrived. */
  maxWaitMilliseconds: number;
  /** The chat must have been quiet this long since its newest waiting message. */
  quietMilliseconds: number;
}

/** No waiting: the head is claimed the moment it is the oldest of its queue (tests, callbacks). */
export const NO_PRIVATE_BURST: TelegramPrivateBurstPolicy = {
  maxWaitMilliseconds: 0,
  quietMilliseconds: 0,
};

/**
 * What the ingress does with a message that carries a file: queues it whole, queues its words with
 * a note of the file (an external group without the right), or drops it.
 */
export type TelegramMediaDecision = "accepted" | "described" | "dropped";

export interface TelegramIngressRepository {
  acceptMedia(input: {
    chatId: string;
    chatType: "channel" | "group" | "private" | "supergroup";
    mediaKind: Exclude<TelegramInboundMediaKind, "none">;
    /** Without its file the update still says something: its words and a note of what came. */
    describable?: boolean;
    updateId: string;
  }): Promise<TelegramMediaDecision>;
  beginVoiceTranscription(updateId: string, leaseToken: string): Promise<"completed" | "started">;
  beginDispatch(updateId: string, leaseToken: string): Promise<void>;
  /**
   * Leases the pending updates that directly follow `afterUpdateId` in one queue, in order, for as
   * long as `accept` admits each payload; the first refusal or voice item ends the run unleased.
   */
  claimFollowing(input: {
    accept: (payload: Record<string, unknown>) => boolean;
    afterUpdateId: string;
    /** An album member that arrived within this window is still arriving and ends the run. */
    albumQuietMilliseconds: number;
    leaseMilliseconds: number;
    limit: number;
    queueId: string;
  }): Promise<TelegramIngressClaim[]>;
  /** Every member of a series that called Mia keeps that in its stored payload. */
  markSeriesAddressed(updateIds: readonly string[]): Promise<void>;
  /** The oldest claimable update; a private head still receiving a burst is left alone (`burst`). */
  claimNext(
    leaseMilliseconds: number,
    burst?: TelegramPrivateBurstPolicy,
  ): Promise<TelegramIngressClaim | null>;
  /**
   * Milliseconds until the earliest held chat becomes claimable (a private burst, or a group whose
   * album is arriving), or null when none is held.
   */
  heldChatReadyIn?(burst: TelegramPrivateBurstPolicy): Promise<number | null>;
  complete(updateId: string, leaseToken: string): Promise<void>;
  completeWithSession(
    updateId: string,
    leaseToken: string,
    sessionId: string,
    nextEventIndex: number,
  ): Promise<void>;
  enqueue(input: EnqueueTelegramUpdateInput): Promise<"duplicate" | "inserted">;
  fail(updateId: string, leaseToken: string, failure: TelegramIngressFailure): Promise<void>;
  /** Unanswered confirmation prompts of an Eve session; a parked step resumes only without them. */
  hasPendingApprovals(eveSessionId: string): Promise<boolean>;
  /** Unanswered confirmation prompts in a Telegram chat; a reply to one must stay its own update. */
  hasPendingApprovalsInChat(telegramChatId: string): Promise<boolean>;
  /** Pending queue items behind a leased head, oldest first: the chat's newer, unanswered messages. */
  listPendingAfter(input: {
    afterUpdateId: string;
    limit: number;
    queueId: string;
  }): Promise<{ payload: Record<string, unknown>; receivedAt: Date }[]>;
  rekeyQueue(input: {
    nextContinuationKey: string;
    previousContinuationKey: string;
    queueId: string;
  }): Promise<void>;
  release(updateId: string, leaseToken: string, failure: TelegramIngressFailure): Promise<void>;
  /**
   * Returns a message Eve provably did not receive (its session hook was missing) to the queue and
   * clears the dispatch marker, so the next attempt is not refused as possibly delivered twice.
   */
  releaseUndelivered(
    updateId: string,
    leaseToken: string,
    failure: TelegramIngressFailure,
  ): Promise<void>;
  /**
   * Expires every live `processing` lease. Only the single agent process holds leases, so the
   * leases found alive at process start belong to a predecessor that died mid-turn; without this
   * the chat behind such an item stays silent until the lease times out.
   */
  releaseStaleLeases(): Promise<number>;
  renewLease(updateId: string, leaseToken: string, leaseMilliseconds: number): Promise<Date>;
  sessionEventStreamCursor(sessionId: string): Promise<number>;
  saveVoiceTranscript(updateId: string, leaseToken: string, transcript: string): Promise<void>;
}

export interface ClaimRow {
  attempt_count: number;
  current_continuation_key: string;
  ingress_continuation_key: string;
  lease_expires_at: Date;
  lease_token: string;
  payload: Record<string, unknown>;
  queue_id: string;
  series_addressed: boolean;
  update_id: string;
  voice_file_id: string | null;
  voice_file_size: string | null;
  voice_mime_type: string | null;
  voice_transcript: string | null;
}

export function requireNonEmpty(value: string, code: string, message: string): string {
  if (!value.trim()) throw new AppError(code, message);
  return value;
}

export function requireUpdateId(updateId: string): string {
  if (!/^(0|[1-9]\d*)$/.test(updateId) || BigInt(updateId) > POSTGRES_BIGINT_MAX) {
    throw new AppError(
      "AGENT_TELEGRAM_UPDATE_ID_INVALID",
      "Telegram передал некорректный идентификатор обновления. Проверьте журнал интеграции",
    );
  }
  return updateId;
}

export function requireLeaseMilliseconds(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new AppError(
      "AGENT_TELEGRAM_LEASE_INVALID",
      "Срок аренды обработки Telegram должен быть положительным целым числом",
    );
  }
  return value;
}

export function requireUuid(value: string, code: string, message: string): string {
  if (!UUID_PATTERN.test(value)) throw new AppError(code, message);
  return value;
}

export function requireFailure(failure: TelegramIngressFailure): TelegramIngressFailure {
  requireNonEmpty(
    failure.code,
    "AGENT_TELEGRAM_FAILURE_CODE_INVALID",
    "Для ошибки обработки Telegram не задан стабильный код",
  );
  requireNonEmpty(
    failure.message,
    "AGENT_TELEGRAM_FAILURE_MESSAGE_INVALID",
    "Для ошибки обработки Telegram не задано понятное описание",
  );
  return failure;
}

export function validateEnqueueInput(input: EnqueueTelegramUpdateInput): void {
  requireUpdateId(input.updateId);
  requireNonEmpty(
    input.continuationKey,
    "AGENT_TELEGRAM_CONTINUATION_INVALID",
    "Не удалось определить очередь Telegram для входящего сообщения",
  );
  if (!input.payload || Array.isArray(input.payload)) {
    throw new AppError(
      "AGENT_TELEGRAM_PAYLOAD_INVALID",
      "Telegram передал некорректное обновление. Проверьте настройку webhook",
    );
  }
  if (!input.voice) return;

  // Voice metadata is persisted before any provider call and must be complete enough to replay.
  requireNonEmpty(
    input.voice.fileId,
    "AGENT_TELEGRAM_VOICE_INVALID",
    "Telegram передал неполные данные голосового сообщения. Запишите и отправьте его заново",
  );
  if (
    input.voice.fileSize !== undefined &&
    (!Number.isSafeInteger(input.voice.fileSize) || input.voice.fileSize <= 0)
  ) {
    throw new AppError(
      "AGENT_TELEGRAM_VOICE_INVALID",
      "Telegram передал некорректный размер голосового сообщения. Запишите и отправьте его заново",
    );
  }
}

export function mapTelegramIngressClaim(row: ClaimRow): TelegramIngressClaim {
  // Optional voice fields become a single typed value so callers cannot observe partial metadata.
  const voice = row.voice_file_id
    ? {
        fileId: row.voice_file_id,
        ...(row.voice_file_size === null ? {} : { fileSize: Number(row.voice_file_size) }),
        ...(row.voice_mime_type === null ? {} : { mimeType: row.voice_mime_type }),
      }
    : null;
  return {
    attemptCount: row.attempt_count,
    deliveryContinuationKey: row.current_continuation_key,
    ingressContinuationKey: row.ingress_continuation_key,
    leaseExpiresAt: row.lease_expires_at,
    leaseToken: row.lease_token,
    payload: row.payload,
    queueId: row.queue_id,
    seriesAddressed: row.series_addressed,
    transcript: row.voice_transcript,
    updateId: row.update_id,
    voice,
  };
}
