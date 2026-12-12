/**
 * The bot joining or leaving a group, read from Telegram's `my_chat_member` (plan
 * 2026-12-08-product-fixes).
 *
 * Constructs covered:
 * - `parseGroupJoinChange`: only absent → present is a join (with who added it and the title);
 *   present → absent is a leave; a promotion, a private chat, a channel and an unreadable shape say
 *   nothing.
 */
import { describe, expect, it } from "vitest";

import { parseGroupJoinChange } from "./group-join-update.js";

function update(input: {
  chatType?: string;
  from?: Record<string, unknown>;
  newStatus: string;
  newIsMember?: boolean;
  oldStatus: string;
  title?: string;
}): Record<string, unknown> {
  return {
    my_chat_member: {
      chat: {
        id: -1001,
        type: input.chatType ?? "supergroup",
        ...(input.title === undefined ? { title: "Семья" } : { title: input.title }),
      },
      date: 1_700_000_000,
      from: input.from ?? { first_name: "Анна", id: 101, is_bot: false },
      new_chat_member: {
        status: input.newStatus,
        ...(input.newIsMember === undefined ? {} : { is_member: input.newIsMember }),
        user: { id: 999, is_bot: true },
      },
      old_chat_member: { status: input.oldStatus, user: { id: 999, is_bot: true } },
    },
    update_id: 5001,
  };
}

describe("parseGroupJoinChange", () => {
  it.each(["member", "administrator"])("reads an addition as %s as a join", (status) => {
    expect(parseGroupJoinChange(update({ newStatus: status, oldStatus: "left" }))).toEqual({
      addedByTelegramUserId: "101",
      chatId: "-1001",
      joinedAt: new Date(1_700_000_000_000),
      kind: "joined",
      title: "Семья",
    });
  });

  it("reads a return after a kick as a join", () => {
    expect(
      parseGroupJoinChange(update({ newStatus: "member", oldStatus: "kicked" })),
    ).toMatchObject({ kind: "joined" });
  });

  it("does not read a promotion of a bot already in the group as a join", () => {
    expect(
      parseGroupJoinChange(update({ newStatus: "administrator", oldStatus: "member" })),
    ).toBeNull();
  });

  it.each([
    ["left", undefined],
    ["kicked", undefined],
    ["restricted", false],
  ] as const)("reads a change to %s as a leave", (status, isMember) => {
    expect(
      parseGroupJoinChange(
        update({
          newStatus: status,
          oldStatus: "member",
          ...(isMember === undefined ? {} : { newIsMember: isMember }),
        }),
      ),
    ).toEqual({ chatId: "-1001", kind: "left", leftAt: new Date(1_700_000_000_000) });
  });

  it.each(["private", "channel"])("says nothing about a %s chat", (chatType) => {
    expect(
      parseGroupJoinChange(update({ chatType, newStatus: "member", oldStatus: "left" })),
    ).toBeNull();
  });

  it("says nothing about a join made by another bot or without a title", () => {
    expect(
      parseGroupJoinChange(
        update({
          from: { first_name: "Бот", id: 303, is_bot: true },
          newStatus: "member",
          oldStatus: "left",
        }),
      ),
    ).toBeNull();
    expect(
      parseGroupJoinChange(update({ newStatus: "member", oldStatus: "left", title: "" })),
    ).toBeNull();
  });
});
