/**
 * Session rotation policy tests.
 *
 * Constructs covered:
 * - `continuationTokenForGeneration`: generation-zero compatibility and isolated successors.
 * - `sessionNeedsRotation`: inactivity, replay-safe turn-limit, manual, and pending-operation rules.
 * - Documents in the history (plan 2026-12-03, part 2): the session rotates before its oldest file
 *   is 29 days old (DeepSeek keeps it 30 and refuses a request naming a gone file) and before a turn
 *   could bring it past 20 (a request takes at most 20 documents); the thread is handed over.
 */
import { describe, expect, it } from "vitest";

import {
  continuationTokenForGeneration,
  sessionNeedsRotation,
  sessionRotationReason,
} from "./session-policy.js";

const NOW = new Date("2026-07-12T12:00:00.000Z");
const NO_DOCUMENTS = { count: 0, oldestUploadedAt: null };

describe("session rotation policy", () => {
  it("keeps the existing Eve continuation token for generation zero", () => {
    expect(continuationTokenForGeneration("101::", 0)).toBe("101::");
    expect(continuationTokenForGeneration("101::", 1)).toBe("101:::osinara:1");
  });

  it("rotates after inactivity or before the Eve workflow journal becomes replay-unsafe", () => {
    expect(
      sessionNeedsRotation({
        completedTurns: 1,
        documents: NO_DOCUMENTS,
        lastActivityAt: new Date("2026-06-12T11:59:59.999Z"),
        now: NOW,
        pendingOperation: false,
        rotationRequestedAt: null,
      }),
    ).toBe(true);
    expect(
      sessionNeedsRotation({
        completedTurns: 49,
        documents: NO_DOCUMENTS,
        lastActivityAt: NOW,
        now: NOW,
        pendingOperation: false,
        rotationRequestedAt: null,
      }),
    ).toBe(false);
    expect(
      sessionNeedsRotation({
        completedTurns: 50,
        documents: NO_DOCUMENTS,
        lastActivityAt: NOW,
        now: NOW,
        pendingOperation: false,
        rotationRequestedAt: null,
      }),
    ).toBe(true);
  });

  it("defers every rotation reason while a HITL or OAuth operation is pending", () => {
    expect(
      sessionNeedsRotation({
        completedTurns: 50,
        documents: NO_DOCUMENTS,
        lastActivityAt: new Date("2026-01-01T00:00:00.000Z"),
        now: NOW,
        pendingOperation: true,
        rotationRequestedAt: NOW,
      }),
    ).toBe(false);
  });

  it("honours an explicit new-context request before automatic thresholds", () => {
    expect(
      sessionNeedsRotation({
        completedTurns: 2,
        documents: NO_DOCUMENTS,
        lastActivityAt: NOW,
        now: NOW,
        pendingOperation: false,
        rotationRequestedAt: NOW,
      }),
    ).toBe(true);
  });

  it("names the reason: a request beats staleness, staleness beats the turn limit", () => {
    const base = {
      documents: NO_DOCUMENTS,
      lastActivityAt: NOW,
      now: NOW,
      pendingOperation: false,
      rotationRequestedAt: null,
    };
    expect(sessionRotationReason({ ...base, completedTurns: 3 })).toBeNull();
    expect(sessionRotationReason({ ...base, completedTurns: 50 })).toBe("turns");
    expect(
      sessionRotationReason({
        ...base,
        completedTurns: 50,
        documents: NO_DOCUMENTS,
        lastActivityAt: new Date("2026-06-01T00:00:00.000Z"),
      }),
    ).toBe("inactivity");
    expect(
      sessionRotationReason({
        ...base,
        completedTurns: 50,
        documents: NO_DOCUMENTS,
        lastActivityAt: new Date("2026-06-01T00:00:00.000Z"),
        rotationRequestedAt: NOW,
      }),
    ).toBe("requested");
    expect(
      sessionRotationReason({
        ...base,
        completedTurns: 50,
        documents: NO_DOCUMENTS,
        pendingOperation: true,
        rotationRequestedAt: NOW,
      }),
    ).toBeNull();
  });

  it("rotates before a document in the history expires or the documents pass a request's limit", () => {
    const base = {
      completedTurns: 3,
      lastActivityAt: NOW,
      now: NOW,
      pendingOperation: false,
      rotationRequestedAt: null,
    };
    const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1_000);

    expect(
      sessionRotationReason({ ...base, documents: { count: 1, oldestUploadedAt: daysAgo(28) } }),
    ).toBeNull();
    expect(
      sessionRotationReason({ ...base, documents: { count: 1, oldestUploadedAt: daysAgo(29) } }),
    ).toBe("document_age");
    expect(
      sessionRotationReason({ ...base, documents: { count: 18, oldestUploadedAt: daysAgo(1) } }),
    ).toBeNull();
    // A turn brings at most two documents (its message and the one it answers): 19 + 2 > 20.
    expect(
      sessionRotationReason({ ...base, documents: { count: 19, oldestUploadedAt: daysAgo(1) } }),
    ).toBe("documents");
    expect(
      sessionRotationReason({
        ...base,
        documents: { count: 19, oldestUploadedAt: daysAgo(1) },
        pendingOperation: true,
      }),
    ).toBeNull();
  });
});
