/**
 * Verified Telegram reply attachment extraction tests.
 *
 * Constructs covered:
 * - External replies expose supported text-document candidates without accepting binary documents.
 * - Exact chat binding prevents a nested reply payload from selecting another group's attachment.
 * - A reply to a Rich Message (a channel post) finds the file lifted out of its blocks, in a group
 *   and in a private chat, as the same post does as the current message (review of part 2).
 */
import type { TelegramMessage } from "eve/channels/telegram";
import { describe, expect, it } from "vitest";

import { replyImageTarget } from "./attachments/telegram-turn-images.js";
import type { RegisteredGroup } from "./family-access.js";
import { telegramReplyAttachmentTarget } from "./telegram-reply-attachment.js";

const group: RegisteredGroup = {
  familyId: "family-1",
  groupId: "group-1",
  messageMode: "addressed_only",
  telegramChatId: "-1001",
  toolAllowlist: ["import_telegram_attachment"],
  type: "external",
};

function currentReply(fileName: string, targetChatId = -1001): TelegramMessage {
  return {
    attachments: [],
    caption: "",
    chat: { id: "-1001", title: "Внешняя группа", type: "supergroup" },
    from: { firstName: "Анна", id: "101", isBot: false },
    messageId: "42",
    raw: {
      date: 1_700_000_001,
      reply_to_message: {
        chat: { id: targetChatId, title: "Внешняя группа", type: "supergroup" },
        date: 1_700_000_000,
        document: {
          file_id: "telegram-document",
          file_name: fileName,
          mime_type: "application/octet-stream",
        },
        from: { first_name: "Пётр", id: 102, is_bot: false },
        message_id: 41,
      },
    },
    replyToMessage: {
      chat: { id: "-1001", title: "Внешняя группа", type: "supergroup" },
      from: { firstName: "Пётр", id: "102", isBot: false },
      messageId: "41",
    },
    text: "Прочитай этот файл",
  };
}

describe("telegramReplyAttachmentTarget", () => {
  it("returns one supported text-document candidate from the exact external group", () => {
    expect(telegramReplyAttachmentTarget(currentReply("notes.md"), group)).toMatchObject({
      attachments: [{ fileName: "notes.md", kind: "document" }],
      messageId: "41",
    });
  });

  it("rejects an unsupported binary-document candidate", () => {
    expect(telegramReplyAttachmentTarget(currentReply("archive.zip"), group)).toBeNull();
  });

  // Plan 2026-12-03, part 2: a PDF, Word or PowerPoint file answered in an external group may go
  // into the request; the turn checks the group's documents right before any download.
  it("returns an office document candidate from the exact external group", () => {
    expect(telegramReplyAttachmentTarget(currentReply("report.pdf"), group)).toMatchObject({
      attachments: [{ fileName: "report.pdf", kind: "document" }],
      messageId: "41",
    });
  });

  it("rejects a nested reply attachment from another chat", () => {
    expect(telegramReplyAttachmentTarget(currentReply("notes.txt", -1002), group)).toBeNull();
  });

  it("finds the file of a Rich Message it answers, in a group and in a private chat", () => {
    const pdf = {
      file_id: "pdf-file",
      file_name: "contract.pdf",
      file_unique_id: "u-pdf",
      mime_type: "application/pdf",
    };
    const photo = [{ file_id: "photo-file", file_unique_id: "u-photo", height: 90, width: 160 }];
    for (const [block, kind] of [
      [{ document: pdf, type: "document" }, "document"],
      [{ photo, type: "photo" }, "photo"],
    ] as const) {
      const base = currentReply("unused.pdf");
      const rich = {
        chat: { id: -1001, title: "Внешняя группа", type: "supergroup" },
        date: 1_700_000_000,
        from: { first_name: "Пётр", id: 102, is_bot: false },
        message_id: 41,
        rich_message: { blocks: [{ text: "Во вложении", type: "paragraph" }, block] },
      };
      const inGroup: TelegramMessage = { ...base, raw: { ...base.raw, reply_to_message: rich } };
      const inPrivate: TelegramMessage = {
        ...inGroup,
        chat: { id: "-1001", type: "private" },
      };

      expect(
        telegramReplyAttachmentTarget(inGroup, {
          ...group,
          toolAllowlist: ["inspect_workspace_image"],
        })?.attachments,
      ).toEqual([expect.objectContaining({ kind })]);
      expect(replyImageTarget(inPrivate)?.attachments).toEqual([expect.objectContaining({ kind })]);
    }
  });
});
