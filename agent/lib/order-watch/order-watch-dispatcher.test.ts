/**
 * Order watch tick tests.
 *
 * Constructs covered:
 * - A changed status is kept before it is sent and recorded in the person's notification history;
 *   an unchanged one reschedules quietly.
 * - A message Telegram refused is told again on the next tick; one whose fate is unknown (a timeout
 *   after sending) is not repeated; a chat that is gone ends the watch.
 * - A failed look reschedules and counts; the last allowed failure, a lost login and an order the
 *   site no longer knows end the watch with a message saying why. Such an end is kept with its text
 *   before it is told; a refused one is told again on the next tick without looking at the order, a
 *   told one closes quietly. A final status already told closes quietly too.
 * - A watch past its deadline ends without looking at the order; one of a person who left the
 *   family ends without a word; a busy browser leaves the watch for the next tick.
 * - A lease another tick took writes nothing more; a failing tick start is logged by its code.
 * - Live card: the first look sends the card, reserved in the kept state before it goes, so a crash
 *   never sends a second one; steps the card shows stay quiet, the loud ones are still told; the card
 *   is edited only when what it shows changed; a card that failed to go leaves the watch telling
 *   everything in text, and is not tried again. A step is quiet only when the card now shows it: a
 *   failed edit or widgets switched off leave the text on; a Lavka order the site does not show yet
 *   gets no card.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppError } from "../app-error.js";
import { TelegramRecipientUnreachableError } from "../memory-review/memory-review-owner-alert-transport.js";
import { ORDER_WATCH_MAX_FAILURES } from "./order-watch-config.js";
import {
  createOrderWatchDispatcher,
  OrderWatchDeliveryRefusedError,
  type OrderObservation,
} from "./order-watch-dispatcher.js";
import type { ClaimedOrderWatch } from "./order-watch-repository.js";

const NOW = new Date("2026-10-26T12:00:00Z");
const NEXT = new Date(NOW.getTime() + 60_000);

function watch(overrides: Partial<ClaimedOrderWatch> = {}): ClaimedOrderWatch {
  return {
    createdAt: new Date("2026-10-26T11:50:00Z"),
    deadlineAt: new Date("2026-10-26T17:50:00Z"),
    failures: 0,
    familyId: "family-1",
    id: "watch-1",
    lastState: { car: null, plates: null, status: "search" },
    leaseToken: "lease-1",
    orderId: "order-1",
    sandboxSessionId: "thread-1",
    service: "yandex_taxi",
    telegramChatId: "101",
    userId: "user-1",
    ...overrides,
  };
}

const driving: OrderObservation = {
  service: "yandex_taxi",
  taxi: {
    car: "Белый Kia Rio",
    driver: null,
    finalCost: null,
    minutesLeft: 5,
    plates: "А123ВС777",
    status: "driving",
  },
};
const drivingState = { car: "Белый Kia Rio", plates: "А123ВС777", status: "driving" };
const browserTimeout = () => new AppError("AGENT_BROWSER_TIMEOUT", "Браузер не ответил");

function harness(
  claimed: ClaimedOrderWatch[],
  observe: (watch: ClaimedOrderWatch) => Promise<OrderObservation | "busy">,
  options: { member?: boolean } = {},
) {
  const repository = {
    claimDue: vi.fn().mockResolvedValue(claimed),
    finish: vi.fn().mockResolvedValue(undefined),
    purgeFinished: vi.fn().mockResolvedValue(0),
    release: vi.fn().mockResolvedValue(undefined),
    reschedule: vi.fn().mockResolvedValue(undefined),
    saveState: vi.fn().mockResolvedValue(undefined),
  };
  const send = vi.fn().mockResolvedValue({ messageId: "900", text: "" });
  const record = vi.fn().mockResolvedValue(undefined);
  const observeSpy = vi.fn(observe);
  const isMember = vi.fn().mockResolvedValue(options.member ?? true);
  const reachable = vi.fn().mockResolvedValue(true);
  const dispatch = createOrderWatchDispatcher({
    isMember,
    observe: observeSpy,
    reachable,
    record,
    repository,
    send,
  });
  return { dispatch, observe: observeSpy, reachable, record, repository, send };
}

describe("order watch dispatcher", () => {
  afterEach(() => vi.restoreAllMocks());

  it("asks whether the chat can be reached before it keeps the status as told", async () => {
    // The kept status is the mark that the message went. When the recipient check failed after
    // it and the database could not take the status back either, the next tick closed the watch
    // with nothing sent.
    const down = harness([watch()], async () => driving);
    down.reachable.mockRejectedValueOnce(new Error("database unavailable"));
    await down.dispatch(NOW);
    expect(down.repository.saveState).not.toHaveBeenCalled();
    expect(down.send).not.toHaveBeenCalled();
    expect(down.repository.finish).not.toHaveBeenCalled();

    const gone = harness([watch()], async () => driving);
    gone.reachable.mockResolvedValueOnce(false);
    await gone.dispatch(NOW);
    expect(gone.repository.saveState).not.toHaveBeenCalled();
    expect(gone.send).not.toHaveBeenCalled();
    expect(gone.repository.finish).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        errorCode: "AGENT_TELEGRAM_RECIPIENT_UNREACHABLE",
        reason: "unreachable",
      }),
    );

    // The watch's own end is a message too.
    const endDown = harness([watch({ failures: ORDER_WATCH_MAX_FAILURES - 1 })], async () => {
      throw browserTimeout();
    });
    endDown.reachable.mockRejectedValueOnce(new Error("database unavailable"));
    await endDown.dispatch(NOW);
    expect(endDown.repository.saveState).not.toHaveBeenCalled();
    expect(endDown.send).not.toHaveBeenCalled();
  });

  it("stops telling an end Telegram keeps refusing", async () => {
    const ended = (endAttempts: number) =>
      harness(
        [
          watch({
            lastState: {
              endAttempts,
              endCode: "AGENT_BROWSER_TIMEOUT",
              endRetry: true,
              endText: "Перестала следить.",
              ended: "failed",
              status: "search",
            },
          }),
        ],
        async () => driving,
      );
    const again = ended(ORDER_WATCH_MAX_FAILURES - 2);
    again.send.mockRejectedValueOnce(new OrderWatchDeliveryRefusedError(400));
    await again.dispatch(NOW);
    expect(again.repository.finish).not.toHaveBeenCalled();
    expect(again.repository.reschedule).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        state: expect.objectContaining({ endAttempts: ORDER_WATCH_MAX_FAILURES - 1 }),
      }),
    );

    // The end's own message: the recipient is asked once, before the end is kept as told.
    expect(again.reachable).toHaveBeenCalledTimes(1);
    expect(again.reachable.mock.invocationCallOrder[0]).toBeLessThan(
      again.repository.saveState.mock.invocationCallOrder[0]!,
    );

    const last = ended(ORDER_WATCH_MAX_FAILURES - 1);
    last.send.mockRejectedValueOnce(new OrderWatchDeliveryRefusedError(400));
    await last.dispatch(NOW);
    expect(last.repository.reschedule).not.toHaveBeenCalled();
    expect(last.repository.finish).toHaveBeenCalledWith(expect.anything(), {
      errorCode: "AGENT_ORDER_WATCH_DELIVERY_FAILED",
      reason: "failed",
      state: null,
    });
  });

  it("logs why a message did not go", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const refused = harness([watch()], async () => driving);
    refused.send.mockRejectedValueOnce(
      new OrderWatchDeliveryRefusedError("not_started", "telegram_unreachable"),
    );
    await refused.dispatch(NOW);

    expect(logged.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
      expect.objectContaining({
        code: "AGENT_ORDER_WATCH_DELIVERY_FAILED",
        reason: "telegram_unreachable",
        status: "not_started",
      }),
    );
  });

  it("keeps the new status, then tells it and records it in the notification history", async () => {
    const { dispatch, reachable, record, repository, send } = harness(
      [watch()],
      async () => driving,
    );
    await dispatch(NOW);
    // Asked once, before anything is kept or sent: a second question after the status is kept
    // is the check whose failure lost a message.
    expect(reachable).toHaveBeenCalledTimes(1);
    expect(reachable.mock.invocationCallOrder[0]).toBeLessThan(
      repository.saveState.mock.invocationCallOrder[0]!,
    );
    expect(repository.saveState).toHaveBeenCalledWith(
      expect.objectContaining({ id: "watch-1" }),
      drivingState,
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ id: "watch-1" }),
      "Такси едет: Белый Kia Rio, А123ВС777, будет через 5 мин.",
    );
    expect(repository.saveState.mock.invocationCallOrder[0]).toBeLessThan(
      send.mock.invocationCallOrder[0]!,
    );
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ id: "watch-1" }),
      { messageId: "900", text: "" },
      expect.any(Date),
    );
    expect(repository.reschedule).toHaveBeenCalledWith(expect.objectContaining({ id: "watch-1" }), {
      errorCode: null,
      nextCheckAt: NEXT,
      state: drivingState,
    });
    expect(repository.purgeFinished).toHaveBeenCalledOnce();
  });

  it("reschedules quietly when nothing changed and ends with the order", async () => {
    const quiet = harness([watch({ lastState: drivingState })], async () => driving);
    await quiet.dispatch(NOW);
    expect(quiet.send).not.toHaveBeenCalled();
    expect(quiet.repository.reschedule).toHaveBeenCalledOnce();

    const ended = harness([watch({ lastState: { status: "transporting" } })], async () => ({
      service: "yandex_taxi",
      taxi: { ...driving.taxi, status: "complete" },
    }));
    await ended.dispatch(NOW);
    expect(ended.send).toHaveBeenCalledWith(expect.anything(), "Поездка завершена.");
    expect(ended.repository.finish).toHaveBeenCalledWith(expect.anything(), {
      errorCode: null,
      reason: "order_ended",
      state: { car: "Белый Kia Rio", plates: "А123ВС777", status: "complete" },
    });
  });

  it("tells again a message Telegram refused, never one whose fate is unknown, and stops for a chat that is gone", async () => {
    const refused = harness([watch()], async () => driving);
    refused.send.mockRejectedValueOnce(new OrderWatchDeliveryRefusedError(429));
    await refused.dispatch(NOW);
    // The look itself went well: a refused message is no failed check of the order, or nine of
    // them and one browser hiccup would end the watch as "could not check ten times".
    expect(refused.repository.reschedule).toHaveBeenCalledWith(expect.anything(), {
      errorCode: "AGENT_ORDER_WATCH_DELIVERY_FAILED",
      lookFailed: false,
      nextCheckAt: NEXT,
      state: { car: null, plates: null, status: "search" },
    });
    expect(refused.record).not.toHaveBeenCalled();

    const unknown = harness([watch()], async () => driving);
    unknown.send.mockRejectedValueOnce(
      new DOMException("The operation timed out.", "TimeoutError"),
    );
    await unknown.dispatch(NOW);
    expect(unknown.repository.reschedule).toHaveBeenCalledWith(expect.anything(), {
      errorCode: null,
      nextCheckAt: NEXT,
      state: drivingState,
    });

    const gone = harness([watch()], async () => driving);
    gone.send.mockRejectedValueOnce(new TelegramRecipientUnreachableError("101", "blocked"));
    await gone.dispatch(NOW);
    expect(gone.repository.finish).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "unreachable" }),
    );
  });

  it("counts a failed look and gives up on the last one, telling why before the watch closes", async () => {
    const hung = harness([watch({ failures: 2 })], async () => {
      throw browserTimeout();
    });
    await hung.dispatch(NOW);
    expect(hung.repository.reschedule).toHaveBeenCalledWith(expect.anything(), {
      errorCode: "AGENT_BROWSER_TIMEOUT",
      nextCheckAt: NEXT,
      state: null,
    });
    expect(hung.send).not.toHaveBeenCalled();

    const last = harness([watch({ failures: ORDER_WATCH_MAX_FAILURES - 1 })], async () => {
      throw browserTimeout();
    });
    await last.dispatch(NOW);
    const failedText = `Не получается проверить заказ такси уже ${ORDER_WATCH_MAX_FAILURES} раз подряд, перестала следить. Спросите меня о статусе или посмотрите в приложении.`;
    expect(last.repository.saveState).toHaveBeenCalledWith(expect.anything(), {
      car: null,
      endCode: "AGENT_BROWSER_TIMEOUT",
      endText: failedText,
      ended: "failed",
      plates: null,
      status: "search",
    });
    expect(last.send.mock.calls[0]?.[1]).toMatch(/^Не получается проверить заказ такси/u);
    expect(last.repository.finish).toHaveBeenCalledWith(expect.anything(), {
      errorCode: "AGENT_BROWSER_TIMEOUT",
      reason: "failed",
      state: null,
    });
    expect(last.send.mock.invocationCallOrder[0]).toBeLessThan(
      last.repository.finish.mock.invocationCallOrder[0]!,
    );

    const refusedEnd = harness([watch({ failures: ORDER_WATCH_MAX_FAILURES - 1 })], async () => {
      throw browserTimeout();
    });
    refusedEnd.send.mockRejectedValueOnce(new OrderWatchDeliveryRefusedError(502));
    await refusedEnd.dispatch(NOW);
    expect(refusedEnd.repository.finish).not.toHaveBeenCalled();
    expect(refusedEnd.repository.reschedule).toHaveBeenCalledWith(expect.anything(), {
      errorCode: "AGENT_ORDER_WATCH_DELIVERY_FAILED",
      lookFailed: false,
      nextCheckAt: NEXT,
      state: {
        car: null,
        endAttempts: 1,
        endCode: "AGENT_BROWSER_TIMEOUT",
        endRetry: true,
        endText: failedText,
        ended: "failed",
        plates: null,
        status: "search",
      },
    });

    // The refused end is told again without a new look, even if the order would look fine now.
    const retry = harness(
      [
        watch({
          lastState: {
            endCode: "AGENT_BROWSER_TIMEOUT",
            endRetry: true,
            endText: failedText,
            ended: "failed",
            status: "search",
          },
        }),
      ],
      async () => driving,
    );
    await retry.dispatch(NOW);
    expect(retry.observe).not.toHaveBeenCalled();
    expect(retry.send).toHaveBeenCalledWith(expect.anything(), failedText);
    expect(retry.repository.finish).toHaveBeenCalledWith(expect.anything(), {
      errorCode: "AGENT_BROWSER_TIMEOUT",
      reason: "failed",
      state: null,
    });

    const told = harness(
      [watch({ lastState: { ended: "failed", status: "search" } })],
      async () => driving,
    );
    await told.dispatch(NOW);
    expect(told.observe).not.toHaveBeenCalled();
    expect(told.send).not.toHaveBeenCalled();
    expect(told.repository.finish).toHaveBeenCalledWith(expect.anything(), {
      errorCode: null,
      reason: "failed",
      state: null,
    });
  });

  it("closes quietly a watch whose final status was already told", async () => {
    for (const [service, status] of [
      ["yandex_taxi", "complete"],
      ["yandex_taxi", "cancelled"],
      ["yandex_lavka", "closed"],
      ["yandex_lavka", "gone"],
    ] as const) {
      const done = harness([watch({ lastState: { seen: true, status }, service })], async () => ({
        lavka: null,
        service: "yandex_lavka",
      }));
      await done.dispatch(NOW);
      expect(done.observe).not.toHaveBeenCalled();
      expect(done.send).not.toHaveBeenCalled();
      expect(done.repository.finish).toHaveBeenCalledWith(expect.anything(), {
        errorCode: null,
        reason: "order_ended",
        state: null,
      });
    }
  });

  it("stops at once without a login or an order", async () => {
    const loggedOut = harness([watch({ service: "yandex_lavka" })], async () => {
      throw new AppError("AGENT_LAVKA_AUTH_REQUIRED", "Лавка не узнаёт вход");
    });
    await loggedOut.dispatch(NOW);
    expect(loggedOut.repository.finish).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ errorCode: "AGENT_LAVKA_AUTH_REQUIRED", reason: "failed" }),
    );
    expect(loggedOut.send.mock.calls[0]?.[1]).toBe(
      "Перестала следить за заказом Лавки: Лавка не узнаёт вход.",
    );

    const unknownOrder = harness([watch()], async () => {
      throw new AppError("AGENT_YANDEX_TAXI_ORDER_NOT_FOUND", "Яндекс Go не нашёл такой заказ");
    });
    await unknownOrder.dispatch(NOW);
    expect(unknownOrder.repository.finish).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "order_ended" }),
    );
  });

  it("ends a watch past its deadline without looking, and one of a person who left the family without a word", async () => {
    const late = harness(
      [watch({ deadlineAt: new Date("2026-10-26T11:59:00Z") })],
      async () => driving,
    );
    await late.dispatch(NOW);
    expect(late.observe).not.toHaveBeenCalled();
    expect(late.repository.finish).toHaveBeenCalledWith(expect.anything(), {
      errorCode: null,
      reason: "deadline",
      state: null,
    });
    expect(late.send.mock.calls[0]?.[1]).toBe(
      "Перестала следить за заказом такси: прошло 6 часов. Спросите меня о статусе, если нужно.",
    );

    const left = harness([watch()], async () => driving, { member: false });
    await left.dispatch(NOW);
    expect(left.observe).not.toHaveBeenCalled();
    expect(left.send).not.toHaveBeenCalled();
    expect(left.repository.finish).toHaveBeenCalledWith(expect.anything(), {
      errorCode: null,
      reason: "stopped",
      state: null,
    });
  });

  it("leaves a watch whose browser is busy for the next tick", async () => {
    const busy = harness([watch()], async () => "busy");
    await busy.dispatch(NOW);
    expect(busy.repository.release).toHaveBeenCalledWith(
      expect.objectContaining({ id: "watch-1" }),
    );
    expect(busy.repository.reschedule).not.toHaveBeenCalled();
    expect(busy.send).not.toHaveBeenCalled();
  });

  it("writes nothing more after another tick took the lease, and logs a tick that could not start", async () => {
    const stale = harness([watch()], async () => driving);
    stale.repository.saveState.mockRejectedValueOnce(
      new AppError("AGENT_ORDER_WATCH_LEASE_STALE", "занято"),
    );
    await stale.dispatch(NOW);
    expect(stale.send).not.toHaveBeenCalled();
    expect(stale.repository.reschedule).not.toHaveBeenCalled();

    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const down = harness([], async () => driving);
    down.repository.claimDue.mockRejectedValueOnce(new Error("connection refused"));
    await expect(down.dispatch(NOW)).resolves.toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("AGENT_ORDER_WATCH_TICK_FAILED"));
  });
});

describe("order watch live card", () => {
  afterEach(() => vi.restoreAllMocks());

  function withCard(
    claimed: ClaimedOrderWatch[],
    observe: (watch: ClaimedOrderWatch) => Promise<OrderObservation | "busy">,
    cardSend = vi.fn().mockResolvedValue("555"),
  ) {
    const repository = {
      claimDue: vi.fn().mockResolvedValue(claimed),
      finish: vi.fn().mockResolvedValue(undefined),
      purgeFinished: vi.fn().mockResolvedValue(0),
      release: vi.fn().mockResolvedValue(undefined),
      reschedule: vi.fn().mockResolvedValue(undefined),
      saveState: vi.fn().mockResolvedValue(undefined),
    };
    const send = vi.fn().mockResolvedValue({ messageId: "900", text: "" });
    const card = { send: cardSend, update: vi.fn().mockResolvedValue(undefined) };
    const reachable = vi.fn().mockResolvedValue(true);
    const dispatch = createOrderWatchDispatcher({
      card,
      isMember: vi.fn().mockResolvedValue(true),
      observe: vi.fn(observe),
      reachable,
      record: vi.fn().mockResolvedValue(undefined),
      repository,
      send,
    });
    return { card, dispatch, reachable, repository, send };
  }

  it("sends no card to a chat that is gone", async () => {
    // The card went out before anyone asked whether the chat can be reached; a quiet step shown
    // by the card was never asked about at all.
    const gone = withCard([watch()], async () => driving);
    gone.reachable.mockResolvedValueOnce(false);
    await gone.dispatch(NOW);

    expect(gone.card.send).not.toHaveBeenCalled();
    expect(gone.send).not.toHaveBeenCalled();
    expect(gone.repository.finish).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        errorCode: "AGENT_TELEGRAM_RECIPIENT_UNREACHABLE",
        reason: "unreachable",
      }),
    );
  });

  it("sends the card on the first look, reserved before it goes, and keeps a step the card shows quiet", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { card, dispatch, repository, send } = withCard([watch()], async () => driving);
    await dispatch(NOW);
    expect(card.send).toHaveBeenCalledWith(
      expect.objectContaining({ id: "watch-1" }),
      expect.stringContaining("Такси"),
    );
    const reservation = repository.saveState.mock.calls[0]![1];
    expect(reservation.card).toEqual({ key: expect.any(String), messageId: null });
    expect(repository.saveState.mock.invocationCallOrder[0]).toBeLessThan(
      card.send.mock.invocationCallOrder[0]!,
    );
    expect(send).not.toHaveBeenCalled();
    expect(repository.reschedule).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        state: { ...drivingState, card: { key: reservation.card.key, messageId: "555" } },
      }),
    );
  });

  it("still tells a loud step, and edits the card only when what it shows changed", async () => {
    const key = (minutes: number) =>
      JSON.stringify({
        c: "Белый Kia Rio",
        d: null,
        k: "taxi",
        m: minutes,
        p: "А123ВС777",
        s: "driving",
      });
    const shown = { ...drivingState, card: { key: key(5), messageId: "555" } };
    const same = withCard([watch({ lastState: shown })], async () => driving);
    await same.dispatch(NOW);
    expect(same.card.update).not.toHaveBeenCalled();
    expect(same.card.send).not.toHaveBeenCalled();

    const closer = withCard([watch({ lastState: shown })], async () => ({
      service: "yandex_taxi",
      taxi: { ...driving.taxi, minutesLeft: 2 },
    }));
    await closer.dispatch(NOW);
    expect(closer.card.update).toHaveBeenCalledWith(
      expect.anything(),
      "555",
      expect.stringContaining('"m":2'),
    );
    expect(closer.send).not.toHaveBeenCalled();

    const arrived = withCard([watch({ lastState: shown })], async () => ({
      service: "yandex_taxi",
      taxi: { ...driving.taxi, status: "waiting" },
    }));
    await arrived.dispatch(NOW);
    expect(arrived.card.update).toHaveBeenCalledOnce();
    expect(arrived.send).toHaveBeenCalledWith(
      expect.anything(),
      "Такси на месте: Белый Kia Rio, А123ВС777.",
    );
  });

  // Codex review of 1.8.55: a step stays quiet only when the card now shows it.
  it("tells a step in text when the card could not be edited to show it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const key = JSON.stringify({ c: null, d: null, k: "taxi", m: null, p: null, s: "search" });
    const searching = withCard(
      [
        watch({
          lastState: { car: null, plates: null, status: "search", card: { key, messageId: "555" } },
        }),
      ],
      async () => driving,
    );
    searching.card.update.mockRejectedValueOnce(new Error("beta down"));

    await searching.dispatch(NOW);

    expect(searching.send).toHaveBeenCalledWith(
      expect.anything(),
      "Такси едет: Белый Kia Rio, А123ВС777, будет через 5 мин.",
    );
  });

  it("tells every step in text once widgets are off, even with a card already in the chat", async () => {
    const repository = {
      claimDue: vi.fn().mockResolvedValue([
        watch({
          lastState: {
            car: null,
            plates: null,
            status: "search",
            card: { key: "old", messageId: "555" },
          },
        }),
      ]),
      finish: vi.fn().mockResolvedValue(undefined),
      purgeFinished: vi.fn().mockResolvedValue(0),
      release: vi.fn().mockResolvedValue(undefined),
      reschedule: vi.fn().mockResolvedValue(undefined),
      saveState: vi.fn().mockResolvedValue(undefined),
    };
    const send = vi.fn().mockResolvedValue({ messageId: "900", text: "" });
    const dispatch = createOrderWatchDispatcher({
      isMember: vi.fn().mockResolvedValue(true),
      observe: vi.fn(async () => driving),
      reachable: vi.fn().mockResolvedValue(true),
      record: vi.fn().mockResolvedValue(undefined),
      repository,
      send,
    });

    await dispatch(NOW);

    expect(send).toHaveBeenCalledWith(
      expect.anything(),
      "Такси едет: Белый Kia Rio, А123ВС777, будет через 5 мин.",
    );
  });

  it("sends no card for a Lavka order the site does not show yet", async () => {
    // A minute after the order: inside the window in which the site may not list it yet.
    const lavka = watch({
      createdAt: new Date(NOW.getTime() - 60_000),
      lastState: null,
      service: "yandex_lavka",
    });
    const waiting = withCard([lavka], async () => ({ lavka: null, service: "yandex_lavka" }));

    await waiting.dispatch(NOW);

    // «Заказ закрыт» on a card for an order that has not appeared yet would be false.
    expect(waiting.card.send).not.toHaveBeenCalled();
    expect(waiting.send).not.toHaveBeenCalled();
  });

  it("tells everything in text when the card did not go, and does not try it again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failed = withCard(
      [watch()],
      async () => driving,
      vi.fn().mockRejectedValue(new Error("beta down")),
    );
    await failed.dispatch(NOW);
    expect(failed.send).toHaveBeenCalledWith(
      expect.anything(),
      "Такси едет: Белый Kia Rio, А123ВС777, будет через 5 мин.",
    );
    const kept = failed.repository.reschedule.mock.calls[0]![1].state;
    expect(kept.card.messageId).toBeNull();

    const later = withCard(
      [watch({ lastState: { ...drivingState, card: kept.card } })],
      async () => ({ service: "yandex_taxi", taxi: { ...driving.taxi, status: "transporting" } }),
    );
    await later.dispatch(NOW);
    expect(later.card.send).not.toHaveBeenCalled();
    expect(later.send).toHaveBeenCalledWith(expect.anything(), "Поездка началась.");
  });
});
