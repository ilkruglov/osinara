/**
 * Production order watches: the person's own browser, their private chat, their notification history.
 *
 * Exports:
 * - `dispatchDueOrderWatches`: the minute tick used by the Eve schedule.
 * - `observeOrder`, `orderMessageReachable`, `sendOrderWatchMessage`: the browser look, the recipient
 *   check and the Telegram message of one watch.
 *
 * Key constructs:
 * - The order is read through the same clients the tools use, in the sandbox that holds the person's
 *   Yandex login (`yandex_taxi` status, `yandex_lavka` tracked orders); nothing is ordered or changed.
 * - A look runs under a hold on the person's browser, taken only while their chat is idle; a turn's
 *   browser commands wait for it (`browser-hold.ts`). A chat that is not idle gives `busy`.
 * - When a look had to move the tab to the service's page, the saved look of that sandbox is dropped:
 *   the model's numbers described a page that is no longer shown.
 * - A message goes only to a chat not already known to be gone, and lands in the person's
 *   notification history, so the next turn knows what Mia said on her own.
 * - With widgets switched on, the order also gets a live card (`order-watch-card.ts`): a Telegram
 *   widget whose state is edited silently as the order moves.
 */
import { randomUUID } from "node:crypto";

import { callTelegramApi } from "eve/channels/telegram";

import { TELEGRAM_API_REQUEST_TIMEOUT_MS } from "../../config.js";
import { AppError } from "../app-error.js";
import type { BrowserDriver } from "../browser/browser-driver.js";
import { browserHoldRepository } from "../browser/browser-hold.js";
import { lookRepository } from "../browser/look-repository.js";
import { productionBrowserDriver } from "../browser/production-browser-driver.js";
import { createLavkaClient } from "../lavka/lavka-client.js";
import { TelegramRecipientUnreachableError } from "../memory-review/memory-review-owner-alert-transport.js";
import {
  proactiveDeliveryRepository,
  type ProactiveDeliveryReceipt,
} from "../proactive-deliveries/proactive-delivery-repository.js";
import { withRequestTimeout } from "../request-signal.js";
import { unreachableTelegramRecipient } from "../telegram-reachability/reachability-guard.js";
import {
  classifyTelegramRecipientFailure,
  type TelegramRecipientUnreachableReason,
} from "../telegram-reachability/recipient-failure.js";
import { TELEGRAM_WIDGETS_ENABLED } from "../telegram-widgets/telegram-widget-availability.js";
import {
  editTelegramWidgetData,
  sendTelegramWidget,
} from "../telegram-widgets/telegram-widget-send.js";
import { createYandexTaxiClient } from "../yandex-taxi/yandex-taxi-client.js";
import { ORDER_WATCH_BROWSER_HOLD_MS, ORDER_WATCH_LOOK_DEADLINE_MS } from "./order-watch-config.js";
import {
  createOrderWatchDispatcher,
  OrderWatchDeliveryRefusedError,
  type OrderObservation,
} from "./order-watch-dispatcher.js";
import { orderWatchRepository, type ClaimedOrderWatch } from "./order-watch-repository.js";

export async function observeOrder(watch: ClaimedOrderWatch): Promise<OrderObservation | "busy"> {
  const hold = { holder: randomUUID(), sandboxSessionId: watch.sandboxSessionId };
  if (
    !(await browserHoldRepository.tryHold({
      ...hold,
      idleChatId: watch.telegramChatId,
      ttlMs: ORDER_WATCH_BROWSER_HOLD_MS,
    }))
  )
    return "busy";
  try {
    // The whole look ends well before the hold does: a command already running when the deadline
    // fires finishes within its own 50 s bound, inside the hold.
    const browser = productionBrowserDriver({
      background: { holder: hold.holder },
      sandboxSessionId: watch.sandboxSessionId,
      signal: AbortSignal.timeout(ORDER_WATCH_LOOK_DEADLINE_MS),
    });
    return await lookAt(watch, browser, () => browserHoldRepository.holdsStill(hold));
  } finally {
    await browserHoldRepository.release(hold).catch((error: unknown) => {
      console.error(
        JSON.stringify({
          code: "AGENT_ORDER_WATCH_HOLD_RELEASE_FAILED",
          error: error instanceof Error ? error.name : "unknown",
          watchId: watch.id,
        }),
      );
    });
  }
}

async function lookAt(
  watch: ClaimedOrderWatch,
  browser: BrowserDriver,
  stillHeld: () => Promise<boolean>,
): Promise<OrderObservation> {
  let moved = false;
  const driver: BrowserDriver = {
    ...browser,
    open: async (url) => {
      moved = true;
      await browser.open(url);
    },
  };
  try {
    if (watch.service === "yandex_taxi") {
      const { order } = await createYandexTaxiClient({ driver }).status(watch.orderId);
      if (order === null)
        throw new AppError("AGENT_YANDEX_TAXI_ORDER_NOT_FOUND", "Яндекс Go не нашёл такой заказ");
      return {
        service: "yandex_taxi",
        taxi: {
          car: order.car,
          driver: order.driver,
          finalCost: order.finalCost,
          minutesLeft: order.minutesLeft,
          plates: order.plates,
          status: order.status,
        },
      };
    }
    const tracked = (await createLavkaClient({ driver }).trackedOrders()).find(
      (order) => order.orderId === watch.orderId,
    );
    return {
      lavka: tracked
        ? { status: tracked.status, subtitle: tracked.subtitle, title: tracked.title }
        : null,
      service: "yandex_lavka",
    };
  } finally {
    // Only while the browser is still the check's: after its hold, a turn's own new look is there.
    if (moved && (await stillHeld().catch(() => false))) {
      await lookRepository.resetSandbox(watch.sandboxSessionId).catch((error: unknown) => {
        console.error(
          JSON.stringify({
            code: "AGENT_ORDER_WATCH_LOOK_RESET_FAILED",
            error: error instanceof Error ? error.name : "unknown",
            watchId: watch.id,
          }),
        );
      });
    }
  }
}

/** What a status message is sent through; the default is the bot's own Telegram API. */
export interface OrderMessageTransport {
  botToken(): string | undefined;
  call(
    botToken: string,
    body: { chat_id: string; text: string },
  ): Promise<{
    body: unknown;
    ok: boolean;
    status: number;
  }>;
  unreachable(chatId: string): Promise<TelegramRecipientUnreachableReason | null>;
}

const telegramMessageTransport: OrderMessageTransport = {
  botToken: () => process.env.TELEGRAM_BOT_TOKEN,
  unreachable: (chatId) => unreachableTelegramRecipient(chatId, "order_watch"),
  call(botToken, body) {
    return callTelegramApi({
      body,
      botToken,
      fetch: withRequestTimeout(fetch, TELEGRAM_API_REQUEST_TIMEOUT_MS),
      method: "sendMessage",
    });
  },
};

/** Transport failures that prove no connection opened, so no request left. */
const NEVER_CONNECTED = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function neverConnected(error: unknown): boolean {
  let cause = error;
  for (let depth = 0; depth < 4 && cause instanceof Error; depth += 1) {
    const code: unknown = "code" in cause ? cause.code : undefined;
    if (typeof code === "string" && NEVER_CONNECTED.has(code)) return true;
    cause = cause.cause;
  }
  return false;
}

/**
 * Whether the chat is not known to be gone: the dispatcher asks before it keeps a status as told.
 * Throws when the database cannot tell.
 */
export async function orderMessageReachable(
  watch: Pick<ClaimedOrderWatch, "telegramChatId">,
  transport: Pick<OrderMessageTransport, "unreachable"> = telegramMessageTransport,
): Promise<boolean> {
  return (await transport.unreachable(watch.telegramChatId)) === null;
}

/**
 * Sends one status message and says by its failure what happened to it (code review of
 * 11 December 2026). Nothing was sent when the token is missing, when no connection to Telegram
 * opened (name resolution, a refused or timed-out connect) or when Telegram answered with a
 * client error: the dispatcher tells it again. After a server error, a timeout or a connection
 * that broke once open, Telegram may have taken the message, and it is never told again (a 502
 * was told twice; a failure before the request counted as told).
 */
export async function sendOrderWatchMessage(
  watch: Pick<ClaimedOrderWatch, "telegramChatId">,
  text: string,
  transport: OrderMessageTransport = telegramMessageTransport,
): Promise<ProactiveDeliveryReceipt> {
  const botToken = transport.botToken();
  if (!botToken) throw new OrderWatchDeliveryRefusedError("not_started", "bot_token_missing");
  let response: Awaited<ReturnType<OrderMessageTransport["call"]>>;
  try {
    response = await transport.call(botToken, { chat_id: watch.telegramChatId, text });
  } catch (error) {
    if (neverConnected(error)) {
      throw new OrderWatchDeliveryRefusedError("not_started", "telegram_unreachable");
    }
    throw error;
  }
  if (!response.ok) {
    const reason = classifyTelegramRecipientFailure(response.status, response.body);
    if (reason !== null) throw new TelegramRecipientUnreachableError(watch.telegramChatId, reason);
    if (response.status >= 500) {
      throw new AppError(
        "AGENT_ORDER_WATCH_DELIVERY_AMBIGUOUS",
        `Telegram не подтвердил сообщение о заказе: HTTP ${response.status}`,
      );
    }
    throw new OrderWatchDeliveryRefusedError(response.status);
  }
  const sentId = (response.body as { result?: { message_id?: unknown } } | null)?.result
    ?.message_id;
  const messageId = typeof sentId === "number" || typeof sentId === "string" ? String(sentId) : "";
  if (!/^[1-9]\d*$/u.test(messageId)) {
    throw new AppError(
      "AGENT_ORDER_WATCH_DELIVERY_AMBIGUOUS",
      "Telegram принял сообщение о заказе, но не подтвердил его идентификатор",
    );
  }
  return { messageId, text };
}

/**
 * The failure of a card send by what Telegram's answer proves: a refusal, or an unknown outcome
 * (a server error, a success without the message), which diagnostics called a refusal too (Codex
 * review, 6 November 2026).
 */
export function orderCardSendFailure(sent: { ambiguous: boolean; status: number }): AppError {
  return sent.ambiguous
    ? new AppError(
        "AGENT_ORDER_WATCH_CARD_AMBIGUOUS",
        `Telegram не подтвердил карточку заказа: HTTP ${sent.status}`,
      )
    : new AppError(
        "AGENT_ORDER_WATCH_CARD_REFUSED",
        `Telegram не принял карточку заказа: HTTP ${sent.status}`,
      );
}

const orderCard = {
  async send(watch: ClaimedOrderWatch, html: string): Promise<string> {
    const sent = await sendTelegramWidget({
      caption: watch.service === "yandex_taxi" ? "Такси: статус заказа" : "Лавка: статус заказа",
      chatId: watch.telegramChatId,
      html,
    });
    if (!sent.ok) throw orderCardSendFailure(sent);
    return sent.messageId;
  },
  async update(watch: ClaimedOrderWatch, messageId: string, data: string): Promise<void> {
    const edited = await editTelegramWidgetData({
      chatData: data,
      chatId: watch.telegramChatId,
      messageId,
    });
    if (!edited.ok)
      throw new AppError(
        "AGENT_ORDER_WATCH_CARD_UPDATE_REFUSED",
        `Telegram не обновил карточку заказа: HTTP ${edited.status}`,
      );
  },
};

export const dispatchDueOrderWatches = createOrderWatchDispatcher({
  ...(TELEGRAM_WIDGETS_ENABLED ? { card: orderCard } : {}),
  isMember: (watch) => orderWatchRepository.isMember(watch),
  observe: observeOrder,
  record: (watch, receipt, deliveredAt) =>
    proactiveDeliveryRepository.record({
      content: receipt.text,
      deliveredAt,
      familyId: watch.familyId,
      groupId: null,
      messageThreadId: null,
      ownerUserId: watch.userId,
      scheduledFor: deliveredAt,
      scope: "personal",
      sourceId: watch.id,
      sourceKind: "order_watch",
      telegramChatId: watch.telegramChatId,
      telegramMessageId: receipt.messageId,
      title: watch.service === "yandex_taxi" ? "Такси" : "Лавка",
    }),
  reachable: (watch) => orderMessageReachable(watch),
  repository: orderWatchRepository,
  send: sendOrderWatchMessage,
});
