/**
 * The current message as the model reads it (plan 2026-12-08-product-fixes).
 *
 * Constructs covered:
 * - `currentTelegramMessageEnvelope`: a message without text carries what came instead
 *   (`nonTextContent`); a plain text message carries no such field.
 */
import { describe, expect, it } from "vitest";

import { currentTelegramMessageEnvelope } from "./telegram-current-message-envelope.js";

const BASE = {
  currentSenderDisplayName: "Анна",
  currentSenderUsername: "anna",
  currentSequence: "7",
  messageText: "",
  replyTargetUnavailable: false,
  replyToSequenceId: null,
};

function payload(envelope: string): Record<string, unknown> {
  return JSON.parse(envelope.split("\n")[1]!) as Record<string, unknown>;
}

describe("currentTelegramMessageEnvelope", () => {
  it("says what came when the message has no text", () => {
    const envelope = currentTelegramMessageEnvelope({
      ...BASE,
      nonTextContent: { kind: "poll", options: ["Дача", "Море"], question: "Куда едем?" },
    });

    expect(payload(envelope)).toMatchObject({
      nonTextContent: { kind: "poll", options: ["Дача", "Море"], question: "Куда едем?" },
      text: "",
    });
  });

  it("adds nothing to a plain text message", () => {
    expect(
      payload(currentTelegramMessageEnvelope({ ...BASE, messageText: "привет" })),
    ).not.toHaveProperty("nonTextContent");
  });
});
