/**
 * Durable session rotation policy.
 *
 * Exports:
 * - `SessionRotationState`: persisted fields used by the decision.
 * - `continuationTokenForGeneration`: preserves generation-zero compatibility.
 * - `sessionRotationReason`: why the session rotates now, or null. A request beats staleness,
 *   staleness beats the turn limit and the documents: only those leave a thread worth handing over.
 * - Documents in the history (plan 2026-12-03, part 2): DeepSeek keeps an uploaded file 30 days and
 *   refuses a whole request that names a gone one, and a request takes at most 20 documents. The
 *   session rotates when its oldest file is 29 days old, or when a turn, which brings at most two
 *   (its message and the one it answers), could take it past 20.
 * - `sessionNeedsRotation`: applies inactivity, turn, manual, and pending-operation rules.
 */
import { SESSION_INACTIVITY_DAYS, SESSION_MAX_COMPLETED_TURNS } from "../../config.js";

/** DeepSeek's limit of documents in one request (api-docs.deepseek.com/guides/document_parsing). */
const REQUEST_MAX_DOCUMENTS = 20;
/** The documents one turn can bring: its message and the message it answers. */
const TURN_MAX_DOCUMENTS = 2;
/** DeepSeek keeps a file 30 days; the session leaves it a day before. */
const DOCUMENT_MAX_AGE_DAYS = 29;

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1_000;

export interface SessionRotationState {
  completedTurns: number;
  /** The session's files still at DeepSeek: how many, and when the oldest was uploaded. */
  documents: { count: number; oldestUploadedAt: Date | null };
  lastActivityAt: Date;
  now: Date;
  pendingOperation: boolean;
  rotationRequestedAt: Date | null;
}

export type SessionRotationReason =
  "document_age" | "documents" | "inactivity" | "requested" | "turns";

export function continuationTokenForGeneration(baseToken: string, generation: number): string {
  // Generation zero deliberately retains Eve's old key so deploy does not reset live chats.
  return generation === 0 ? baseToken : `${baseToken}:osinara:${generation}`;
}

export function sessionRotationReason(state: SessionRotationState): SessionRotationReason | null {
  // An approval or authorization must resume the exact session that requested it.
  if (state.pendingOperation) return null;
  if (state.rotationRequestedAt !== null) return "requested";
  const inactivityCutoff = state.now.getTime() - SESSION_INACTIVITY_DAYS * MILLISECONDS_PER_DAY;
  if (state.lastActivityAt.getTime() < inactivityCutoff) return "inactivity";
  if (state.completedTurns >= SESSION_MAX_COMPLETED_TURNS) return "turns";
  const { count, oldestUploadedAt } = state.documents;
  if (count + TURN_MAX_DOCUMENTS > REQUEST_MAX_DOCUMENTS) return "documents";
  const ageCutoff = state.now.getTime() - DOCUMENT_MAX_AGE_DAYS * MILLISECONDS_PER_DAY;
  if (oldestUploadedAt !== null && oldestUploadedAt.getTime() <= ageCutoff) return "document_age";
  return null;
}

export function sessionNeedsRotation(state: SessionRotationState): boolean {
  return sessionRotationReason(state) !== null;
}
