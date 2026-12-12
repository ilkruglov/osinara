/**
 * The bot joining or leaving a group, as Telegram's `my_chat_member` tells it (plan
 * 2026-12-08-product-fixes).
 *
 * Exports:
 * - `GroupJoinChange`: a join with who added the bot and the group's title, or a leave.
 * - `parseGroupJoinChange`: the change a verified update carries, or null.
 *
 * Key constructs:
 * - Only the bot's own move from absent (`left`, `kicked`, `restricted` without membership) to
 *   present counts as a join: a promotion to administrator of a bot already there tells nothing
 *   new. Statuses per Bot API 10.3, `ChatMember`; `from` is the person who made the change
 *   (`ChatMemberUpdated`).
 * - Private chats and channels are not groups; a join made by another bot names no person.
 */
import { asRecord } from "../json-value.js";

const PRESENT_STATUSES = new Set(["administrator", "creator", "member"]);
const GROUP_CHAT_TYPES = new Set(["group", "supergroup"]);

export type GroupJoinChange =
  | {
      readonly addedByTelegramUserId: string;
      readonly chatId: string;
      readonly joinedAt: Date;
      readonly kind: "joined";
      readonly title: string;
    }
  | { readonly chatId: string; readonly kind: "left"; readonly leftAt: Date };

function safeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/** Null when the status says nothing about presence. */
function present(member: Record<string, unknown> | null): boolean | null {
  const status = member?.status;
  if (typeof status !== "string") return null;
  if (PRESENT_STATUSES.has(status)) return true;
  if (status === "left" || status === "kicked") return false;
  if (status === "restricted") return member?.is_member === true;
  return null;
}

export function parseGroupJoinChange(raw: unknown): GroupJoinChange | null {
  const change = asRecord(asRecord(raw)?.my_chat_member);
  const chat = asRecord(change?.chat);
  if (!chat || !safeInteger(chat.id) || chat.id >= 0) return null;
  if (typeof chat.type !== "string" || !GROUP_CHAT_TYPES.has(chat.type)) return null;
  const before = present(asRecord(change?.old_chat_member));
  const after = present(asRecord(change?.new_chat_member));
  if (before === null || after === null || before === after) return null;
  const chatId = String(chat.id);
  const date = change?.date;
  if (!safeInteger(date) || date <= 0) return null;
  if (!after) return { chatId, kind: "left", leftAt: new Date(date * 1_000) };

  const from = asRecord(change?.from);
  if (!from || !safeInteger(from.id) || from.is_bot !== false) return null;
  if (typeof chat.title !== "string" || !chat.title.trim()) return null;
  return {
    addedByTelegramUserId: String(from.id),
    chatId,
    joinedAt: new Date(date * 1_000),
    kind: "joined",
    title: chat.title,
  };
}
