/**
 * Telling the family owner about a group Mia was added to (plan 2026-12-08-product-fixes).
 *
 * Exports:
 * - `createGroupJoinRecorder`, `recordGroupJoinChange`: the `my_chat_member` side, in the webhook.
 * - `groupJoinNoticeText`: the private message to the owner.
 * - `dispatchGroupJoinNotices`: the schedule side, once a minute.
 *
 * Key constructs:
 * - The webhook only writes the row: a Bot API call may take up to 30 s, and Telegram should get
 *   its 200 at once. A failed write fails the webhook, and Telegram delivers the update again.
 * - The message goes through the owner alert transport, so a blocked or deleted owner chat is
 *   skipped as for the other owner alerts. Logs hold the chat id and a code, never the title.
 */
import { memoryReviewOwnerAlertTransport } from "../memory-review/memory-review-owner-alert-transport.js";
import {
  type GroupJoinNotice,
  type GroupJoinRepository,
  groupJoinRepository,
} from "./group-join-repository.js";
import { parseGroupJoinChange } from "./group-join-update.js";

export function createGroupJoinRecorder(
  repository: Pick<GroupJoinRepository, "recordJoin" | "recordLeave">,
) {
  return async function recordGroupJoinChange(raw: unknown): Promise<void> {
    const change = parseGroupJoinChange(raw);
    if (change === null) return;
    if (change.kind === "left") {
      await repository.recordLeave(change.chatId, change.leftAt);
      return;
    }
    await repository.recordJoin({
      addedByTelegramUserId: change.addedByTelegramUserId,
      chatId: change.chatId,
      joinedAt: change.joinedAt,
      title: change.title,
    });
  };
}

export const recordGroupJoinChange = createGroupJoinRecorder(groupJoinRepository);

export function groupJoinNoticeText(notice: GroupJoinNotice): string {
  const who = notice.addedByOwner
    ? `Вы добавили меня в группу «${notice.title}».`
    : `Меня добавили в группу «${notice.title}»${
        notice.addedByName ? ` (участник семьи: ${notice.addedByName})` : ""
      }.`;
  return [
    who,
    "Пока группа не подключена, я там молчу.",
    "Чтобы подключить, напишите мне здесь «подключи как семейную» (для своих) или «подключи как внешнюю» (для остальных).",
    "Подключить можно, только если вы администратор этой группы в Telegram.",
  ].join(" ");
}

export async function dispatchGroupJoinNotices(
  dependencies: {
    repository: Pick<GroupJoinRepository, "claimUnsent">;
    transport: { deliver(input: { chatId: string; text: string }): Promise<void> };
  } = { repository: groupJoinRepository, transport: memoryReviewOwnerAlertTransport },
): Promise<void> {
  for (const notice of await dependencies.repository.claimUnsent()) {
    try {
      await dependencies.transport.deliver({
        chatId: notice.ownerTelegramUserId,
        text: groupJoinNoticeText(notice),
      });
      console.info(
        JSON.stringify({
          code: "AGENT_TELEGRAM_GROUP_JOIN_NOTICE_SENT",
          telegramChatId: notice.telegramChatId,
        }),
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          code: "AGENT_TELEGRAM_GROUP_JOIN_NOTICE_FAILED",
          error: error instanceof Error ? error.name : "UnknownError",
          telegramChatId: notice.telegramChatId,
        }),
      );
    }
  }
}
