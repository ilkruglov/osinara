/**
 * The owner's tool for the family's members (plan 2026-12-08-product-fixes).
 *
 * Constructs covered:
 * - `manage_family_members`: `list` needs no approval, `remove` always does; both only in the
 *   owner's private chat; `remove` passes the tool call as the operation key and tells the removed
 *   person once, never on a replay; a failed notice does not undo the removal.
 */
import type { ToolContext } from "eve/tools";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { deliver, listMembers, removeMember } = vi.hoisted(() => ({
  deliver: vi.fn(),
  listMembers: vi.fn(),
  removeMember: vi.fn(),
}));

vi.mock("./family-member-repository.js", () => ({
  familyMemberRepository: { listMembers, removeMember },
}));
vi.mock("../memory-review/memory-review-owner-alert-transport.js", () => ({
  memoryReviewOwnerAlertTransport: { deliver },
}));

import manageFamilyMembers from "../tools/manage_family_members.js";

function context(chatType = "private", role = "owner"): ToolContext {
  const caller = {
    attributes: {
      familyId: "family-1",
      memoryScopes: ["personal", "family"],
      role,
      telegramChatId: "101",
      telegramChatType: chatType,
    },
    authenticator: "telegram",
    principalId: "owner-1",
    principalType: "user" as const,
  };
  return {
    callId: "call-remove-1",
    session: {
      auth: { current: caller, initiator: caller },
      id: "session-1",
      turn: { id: "turn-1", sequence: 1 },
    },
  } as unknown as ToolContext;
}

function approvalFor(input: Record<string, unknown>) {
  const approval = (
    manageFamilyMembers as unknown as {
      approval: (context: { toolInput: Record<string, unknown> }) => unknown;
    }
  ).approval;
  return approval({ toolInput: input });
}

const REMOVE = {
  action: "remove" as const,
  memberDisplayName: "Анна",
  memberSince: "2026-12-01T10:00:00.000Z",
  memberTelegramUserId: "202",
};

describe("manage_family_members", () => {
  beforeEach(() => {
    deliver.mockReset();
    listMembers.mockReset();
    removeMember.mockReset();
  });

  it("asks approval for a removal only", () => {
    expect(approvalFor({ action: "list" })).toBe("not-applicable");
    expect(approvalFor(REMOVE)).toBe("user-approval");
  });

  it("lists the family", async () => {
    listMembers.mockResolvedValue([{ displayName: "Анна", telegramUserId: "202" }]);

    await expect(manageFamilyMembers.execute({ action: "list" }, context())).resolves.toEqual({
      members: [{ displayName: "Анна", telegramUserId: "202" }],
    });
    expect(listMembers).toHaveBeenCalledWith("family-1", "owner-1");
  });

  it("removes by the tool call and tells the removed person", async () => {
    removeMember.mockResolvedValue({
      closedApprovals: 0,
      displayName: "Анна",
      replayed: false,
      telegramUserId: "202",
    });
    deliver.mockResolvedValue(undefined);

    await expect(manageFamilyMembers.execute(REMOVE, context())).resolves.toEqual({
      notified: true,
      removed: "Анна",
    });
    expect(removeMember).toHaveBeenCalledWith({
      familyId: "family-1",
      memberDisplayName: "Анна",
      memberSince: "2026-12-01T10:00:00.000Z",
      memberTelegramUserId: "202",
      operationKey: "call-remove-1",
      removedBy: "owner-1",
    });
    expect(deliver).toHaveBeenCalledExactlyOnceWith({
      chatId: "202",
      text: expect.stringContaining("Владелец семьи закрыл вам доступ") as unknown,
    });
  });

  it("does not tell twice on a replay, and keeps the removal when the notice fails", async () => {
    removeMember.mockResolvedValueOnce({
      closedApprovals: 0,
      displayName: "Анна",
      replayed: true,
      telegramUserId: "202",
    });
    await expect(manageFamilyMembers.execute(REMOVE, context())).resolves.toEqual({
      notified: false,
      removed: "Анна",
    });
    expect(deliver).not.toHaveBeenCalled();

    removeMember.mockResolvedValueOnce({
      closedApprovals: 0,
      displayName: "Анна",
      replayed: false,
      telegramUserId: "202",
    });
    deliver.mockRejectedValueOnce(new Error("blocked"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(manageFamilyMembers.execute(REMOVE, context())).resolves.toEqual({
      notified: false,
      removed: "Анна",
    });
  });

  it.each([
    ["a group", "supergroup", "owner"],
    ["a member", "private", "member"],
  ])("refuses %s", async (_case, chatType, role) => {
    await expect(
      manageFamilyMembers.execute({ action: "list" }, context(chatType, role)),
    ).rejects.toBeTruthy();
    expect(listMembers).not.toHaveBeenCalled();
  });
});
