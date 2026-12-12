/**
 * Reminder dispatcher orchestration tests.
 *
 * Constructs covered:
 * - Side-effect marker precedes Telegram delivery and successful completion.
 * - Delivery failures become terminal records without hidden retry.
 * - Timeline failures cannot reclassify a confirmed delivery as failed.
 */
import { describe, expect, it, vi } from "vitest";

import type { ClaimedReminder } from "./reminder-dispatch-repository.js";
import { createReminderDispatcher } from "./reminder-dispatcher.js";

const job: ClaimedReminder = {
  familyId: "00000000-0000-4000-8000-000000000010",
  forumTopicId: null,
  content: "Позвонить врачу",
  delayed: false,
  dueAt: "2026-07-13T06:00:00.000Z",
  id: "00000000-0000-4000-8000-000000000001",
  leaseToken: "00000000-0000-4000-8000-000000000002",
  messageThreadId: null,
  groupId: null,
  ownerUserId: "00000000-0000-4000-8000-000000000011",
  scope: "personal",
  telegramChatId: "101",
  timezone: "Europe/Moscow",
};

describe("reminder dispatcher", () => {
  it("marks dispatch before delivery and completes the exact lease", async () => {
    const order: string[] = [];
    const groupJob = { ...job, groupId: "00000000-0000-4000-8000-000000000012" };
    const repository = {
      claimDue: vi.fn().mockResolvedValue([groupJob]),
      complete: vi.fn().mockImplementation(async () => {
        order.push("complete");
      }),
      fail: vi.fn(),
      markDispatchStarted: vi.fn().mockImplementation(async () => {
        order.push("mark");
      }),
    };
    const receipt = { messageId: "55", text: "Напоминание:\n\nПозвонить врачу" };
    const timeline = {
      recordAgentResponse: vi.fn().mockImplementation(async () => {
        order.push("timeline");
      }),
    };
    const deliver = vi.fn().mockImplementation(async () => {
      order.push("deliver");
      return receipt;
    });
    const dispatch = createReminderDispatcher({ deliver, repository, timeline });

    await expect(dispatch(new Date("2026-07-13T06:00:00.000Z"))).resolves.toBe(1);
    expect(order).toEqual(["mark", "deliver", "complete", "timeline"]);
    expect(repository.complete).toHaveBeenCalledWith(groupJob, expect.any(Date), receipt);
    expect(repository.fail).not.toHaveBeenCalled();
  });

  it("records one terminal failure when Telegram delivery fails", async () => {
    const repository = {
      claimDue: vi.fn().mockResolvedValue([job]),
      complete: vi.fn(),
      fail: vi.fn(),
      markDispatchStarted: vi.fn(),
    };
    const dispatch = createReminderDispatcher({
      deliver: vi.fn().mockRejectedValue(new Error("network unavailable")),
      repository,
      timeline: { recordAgentResponse: vi.fn() },
    });

    await expect(dispatch(new Date("2026-07-13T06:00:00.000Z"))).resolves.toBe(1);
    expect(repository.fail).toHaveBeenCalledWith(job, "AGENT_REMINDER_TELEGRAM_DELIVERY_FAILED");
    expect(repository.complete).not.toHaveBeenCalled();
  });

  it("does not fail or redeliver a reminder when timeline persistence fails after completion", async () => {
    const groupJob = { ...job, groupId: "00000000-0000-4000-8000-000000000012" };
    const repository = {
      claimDue: vi.fn().mockResolvedValue([groupJob]),
      complete: vi.fn(),
      fail: vi.fn(),
      markDispatchStarted: vi.fn(),
    };
    const dispatch = createReminderDispatcher({
      deliver: vi.fn().mockResolvedValue({ messageId: "55", text: "Напоминание" }),
      repository,
      timeline: {
        recordAgentResponse: vi.fn().mockRejectedValue(new Error("timeline unavailable")),
      },
    });

    await expect(dispatch(new Date("2026-07-13T06:00:00.000Z"))).rejects.toThrowError(
      "timeline unavailable",
    );
    expect(repository.complete).toHaveBeenCalledOnce();
    expect(repository.fail).not.toHaveBeenCalled();
  });

  it("delivers the rest of the batch after a group reminder's timeline write failed", async () => {
    // The batch is leased for five minutes: stopping at the failure left up to 24 reminders waiting.
    const groupJob = { ...job, groupId: "00000000-0000-4000-8000-000000000012" };
    const later = { ...job, id: "00000000-0000-4000-8000-000000000003" };
    const repository = {
      claimDue: vi.fn().mockResolvedValue([groupJob, later]),
      complete: vi.fn(),
      fail: vi.fn(),
      markDispatchStarted: vi.fn(),
    };
    const deliver = vi.fn().mockResolvedValue({ messageId: "55", text: "Напоминание" });
    const dispatch = createReminderDispatcher({
      deliver,
      repository,
      timeline: {
        recordAgentResponse: vi.fn().mockRejectedValue(new Error("timeline unavailable")),
      },
    });

    // The outage still surfaces, after every reminder of the batch had its turn.
    await expect(dispatch(new Date("2026-07-13T06:00:00.000Z"))).rejects.toThrowError(
      "timeline unavailable",
    );
    expect(deliver.mock.calls.map(([delivered]) => delivered)).toEqual([groupJob, later]);
    expect(repository.complete).toHaveBeenCalledTimes(2);
    expect(repository.fail).not.toHaveBeenCalled();
  });

  it("logs every reminder whose timeline write failed, by id and without its text", async () => {
    // The schedule that runs the dispatcher ignores its rejection: the log is all that tells.
    const first = { ...job, groupId: "00000000-0000-4000-8000-000000000012" };
    const second = { ...first, id: "00000000-0000-4000-8000-000000000003" };
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const dispatch = createReminderDispatcher({
        deliver: vi.fn().mockResolvedValue({ messageId: "55", text: "Напоминание" }),
        repository: {
          claimDue: vi.fn().mockResolvedValue([first, second]),
          complete: vi.fn(),
          fail: vi.fn(),
          markDispatchStarted: vi.fn(),
        },
        timeline: {
          recordAgentResponse: vi.fn().mockRejectedValue(new Error("timeline unavailable")),
        },
      });
      await expect(dispatch(new Date("2026-07-13T06:00:00.000Z"))).rejects.toThrowError();

      expect(logged.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        { code: "AGENT_REMINDER_TIMELINE_FAILED", error: "Error", reminderId: first.id },
        { code: "AGENT_REMINDER_TIMELINE_FAILED", error: "Error", reminderId: second.id },
      ]);
    } finally {
      logged.mockRestore();
    }
  });
});
