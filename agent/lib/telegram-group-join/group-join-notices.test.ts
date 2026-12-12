/**
 * Telling the owner about a group Mia was added to (plan 2026-12-08-product-fixes).
 *
 * Constructs covered:
 * - `createGroupJoinRecorder`: a join is recorded, a leave forgets the group, anything else is left
 *   alone; a failed write fails the webhook so Telegram delivers the update again.
 * - `groupJoinNoticeText`: names the group, who added Mia, how to connect it and that only an
 *   administrator of the group can.
 * - `dispatchGroupJoinNotices`: sends each claimed notice to its owner; one failure does not stop
 *   the others.
 */
import { describe, expect, it, vi } from "vitest";

import {
  createGroupJoinRecorder,
  dispatchGroupJoinNotices,
  groupJoinNoticeText,
} from "./group-join-notices.js";

function membershipUpdate(oldStatus: string, newStatus: string): Record<string, unknown> {
  return {
    my_chat_member: {
      chat: { id: -1001, title: "Дача", type: "supergroup" },
      date: 1_700_000_000,
      from: { first_name: "Анна", id: 202, is_bot: false },
      new_chat_member: { status: newStatus, user: { id: 999, is_bot: true } },
      old_chat_member: { status: oldStatus, user: { id: 999, is_bot: true } },
    },
    update_id: 5001,
  };
}

function repository() {
  return {
    claimUnsent: vi.fn().mockResolvedValue([]),
    listPending: vi.fn(),
    recordJoin: vi.fn().mockResolvedValue(undefined),
    recordLeave: vi.fn().mockResolvedValue(undefined),
  };
}

describe("createGroupJoinRecorder", () => {
  it("records a join and forgets a leave", async () => {
    const groups = repository();
    const record = createGroupJoinRecorder(groups);

    await record(membershipUpdate("left", "member"));
    await record(membershipUpdate("member", "left"));
    await record(membershipUpdate("member", "administrator"));

    expect(groups.recordJoin).toHaveBeenCalledExactlyOnceWith({
      addedByTelegramUserId: "202",
      chatId: "-1001",
      joinedAt: new Date(1_700_000_000_000),
      title: "Дача",
    });
    expect(groups.recordLeave).toHaveBeenCalledExactlyOnceWith(
      "-1001",
      new Date(1_700_000_000_000),
    );
  });

  it("lets a failed write fail the webhook", async () => {
    const groups = repository();
    groups.recordJoin.mockRejectedValue(new Error("database down"));

    await expect(
      createGroupJoinRecorder(groups)(membershipUpdate("left", "member")),
    ).rejects.toThrow("database down");
  });
});

describe("groupJoinNoticeText", () => {
  it("names the group, who added Mia, how to connect it and who can", () => {
    const text = groupJoinNoticeText({
      addedByName: "Анна",
      addedByOwner: false,
      ownerTelegramUserId: "101",
      telegramChatId: "-1001",
      title: "Дача",
    });

    expect(text).toContain("«Дача»");
    expect(text).toContain("Анна");
    expect(text).toContain("подключи как семейную");
    expect(text).toContain("подключи как внешнюю");
    expect(text).toContain("администратор");
  });

  it("tells the owner it was their own doing without naming them", () => {
    const text = groupJoinNoticeText({
      addedByName: "Владелец",
      addedByOwner: true,
      ownerTelegramUserId: "101",
      telegramChatId: "-1001",
      title: "Дача",
    });

    expect(text).toContain("Вы добавили меня");
    expect(text).not.toContain("Владелец");
  });
});

describe("dispatchGroupJoinNotices", () => {
  it("sends each claimed notice to its owner even when one send fails", async () => {
    const groups = repository();
    const notice = {
      addedByName: "Анна",
      addedByOwner: false,
      ownerTelegramUserId: "101",
      title: "Дача",
    };
    groups.claimUnsent.mockResolvedValue([
      { ...notice, telegramChatId: "-1001" },
      { ...notice, telegramChatId: "-1002" },
    ]);
    const deliver = vi
      .fn()
      .mockRejectedValueOnce(new Error("telegram down"))
      .mockResolvedValueOnce(undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);

    await dispatchGroupJoinNotices({ repository: groups, transport: { deliver } });

    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls.map(([input]) => input.chatId)).toEqual(["101", "101"]);
  });
});
