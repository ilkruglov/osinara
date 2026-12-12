/**
 * The Telegram message of an order watch: what each failure proves.
 *
 * Constructs covered:
 * - `sendOrderWatchMessage`: a missing token and a connection that never opened are a message
 *   that did not go and is told again; a server error or a connection broken after it opened
 *   leaves its fate unknown and is never told again; a client error is a refusal; a chat Telegram
 *   says is gone is named as gone.
 * - `orderMessageReachable`: the recipient check the dispatcher makes before it keeps a status.
 */
import { describe, expect, it, vi } from "vitest";

import { TelegramRecipientUnreachableError } from "../memory-review/memory-review-owner-alert-transport.js";
import { OrderWatchDeliveryRefusedError } from "./order-watch-dispatcher.js";
import {
  type OrderMessageTransport,
  orderMessageReachable,
  sendOrderWatchMessage,
} from "./order-watch-production.js";

const watch = { telegramChatId: "101" };

function transport(answer: { body?: unknown; ok: boolean; status: number }) {
  return {
    botToken: () => "token",
    call: vi.fn(async () => ({ body: answer.body ?? null, ok: answer.ok, status: answer.status })),
    unreachable: vi.fn<OrderMessageTransport["unreachable"]>(async () => null),
  };
}

describe("sendOrderWatchMessage", () => {
  it("returns the receipt of a message Telegram took", async () => {
    const sent = transport({ body: { result: { message_id: 7 } }, ok: true, status: 200 });

    await expect(sendOrderWatchMessage(watch, "Курьер едет", sent)).resolves.toEqual({
      messageId: "7",
      text: "Курьер едет",
    });
    expect(sent.call).toHaveBeenCalledExactlyOnceWith("token", {
      chat_id: "101",
      text: "Курьер едет",
    });
    // The dispatcher asked before it kept the status; asking again here, after it, is what lost
    // a message when the database failed.
    expect(sent.unreachable).not.toHaveBeenCalled();
  });

  it("reports a missing token and a connection that never opened as a message that did not go", async () => {
    const tokenless = { ...transport({ ok: true, status: 200 }), botToken: () => undefined };
    await expect(sendOrderWatchMessage(watch, "Курьер едет", tokenless)).rejects.toMatchObject({
      name: "OrderWatchDeliveryRefusedError",
      reason: "bot_token_missing",
      status: "not_started",
    });
    expect(tokenless.call).not.toHaveBeenCalled();

    // Name resolution failed (the host's DNS did on 11 December 2026): no request left.
    for (const code of ["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]) {
      const offline = transport({ ok: true, status: 200 });
      offline.call.mockRejectedValueOnce(
        new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) }),
      );
      await expect(
        sendOrderWatchMessage(watch, "Курьер едет", offline),
        code,
      ).rejects.toMatchObject({ reason: "telegram_unreachable", status: "not_started" });
    }
  });

  it("leaves the fate of a message unknown when the connection broke after it opened", async () => {
    for (const code of ["ECONNRESET", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT"]) {
      const broken = transport({ ok: true, status: 200 });
      const failure = new TypeError("fetch failed", {
        cause: Object.assign(new Error(code), { code }),
      });
      broken.call.mockRejectedValueOnce(failure);
      await expect(sendOrderWatchMessage(watch, "Курьер едет", broken), code).rejects.toBe(failure);
    }
  });

  it("says whether the chat can be reached, and fails when that cannot be told", async () => {
    const known = transport({ ok: true, status: 200 });
    await expect(orderMessageReachable(watch, known)).resolves.toBe(true);
    known.unreachable.mockResolvedValueOnce("blocked");
    await expect(orderMessageReachable(watch, known)).resolves.toBe(false);
    known.unreachable.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(orderMessageReachable(watch, known)).rejects.toThrow("database unavailable");
  });

  it("leaves the fate of a message unknown after a server error", async () => {
    for (const status of [500, 502, 504]) {
      const failure = await sendOrderWatchMessage(
        watch,
        "Курьер едет",
        transport({ ok: false, status }),
      ).catch((error: unknown) => error);

      expect(failure, String(status)).not.toBeInstanceOf(OrderWatchDeliveryRefusedError);
      expect(failure).toMatchObject({ code: "AGENT_ORDER_WATCH_DELIVERY_AMBIGUOUS" });
    }
  });

  it("reports a client error as a refusal and a blocked chat as gone", async () => {
    await expect(
      sendOrderWatchMessage(watch, "Курьер едет", transport({ ok: false, status: 429 })),
    ).rejects.toMatchObject({ name: "OrderWatchDeliveryRefusedError", status: 429 });
    await expect(
      sendOrderWatchMessage(
        watch,
        "Курьер едет",
        transport({
          body: { description: "Forbidden: bot was blocked by the user" },
          ok: false,
          status: 403,
        }),
      ),
    ).rejects.toBeInstanceOf(TelegramRecipientUnreachableError);
  });
});
