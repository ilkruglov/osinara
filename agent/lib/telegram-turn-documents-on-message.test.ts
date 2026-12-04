/**
 * Documents in the model's own request, through the Telegram message handler (plan 2026-12-03,
 * part 2).
 *
 * Constructs covered:
 * - A private PDF is uploaded for the turn's session and goes into Eve's message as a file part
 *   referenced by its DeepSeek file id, after a line saying whose it is.
 * - A model that cannot take documents says so in the turn; nothing is downloaded.
 * - An external group gets documents only with its documents right, read again live before the
 *   download.
 * - A document that answers Mia's pending question is not downloaded (Eve sends the caption
 *   alone); the turn says a document came.
 * - A refused document (over 50 pages) leaves its context line.
 */
import type { TelegramMessage } from "eve/channels/telegram";
import { describe, expect, it, vi } from "vitest";

import {
  TURN_DOCUMENT_LABELS,
  TURN_DOCUMENT_REFUSALS,
  TURN_DOCUMENT_WHOSE,
  type TurnDocuments,
} from "./attachments/telegram-turn-documents.js";
import {
  BOT_USERNAME,
  groupMessage,
  privateMessage,
  repositories,
  telegramContext,
} from "./telegram-on-message.test-fixtures.js";
import { createTelegramMessageHandler } from "./telegram-on-message.js";

function withPdf(message: TelegramMessage): TelegramMessage {
  return {
    ...message,
    attachments: [
      {
        fileId: "pdf-1",
        fileName: "contract.pdf",
        kind: "document",
        mediaType: "application/pdf",
        size: 900,
      },
    ],
    raw: {
      ...message.raw,
      document: { file_id: "pdf-1", file_name: "contract.pdf", mime_type: "application/pdf" },
    },
  };
}

function ownerRepositories() {
  const repository = repositories();
  repository.telegram.findIdentity.mockResolvedValue({
    familyId: "family-1",
    role: "owner",
    userId: "user-1",
  });
  return repository;
}

const UPLOADED: TurnDocuments = {
  documents: [
    {
      fileId: "file-api-1",
      filename: "contract.pdf",
      mediaType: "application/pdf",
      role: "current",
    },
  ],
  refused: [],
};

function documentsOn(repository: ReturnType<typeof repositories>, loaded = UPLOADED) {
  const load = vi.fn().mockResolvedValue(loaded);
  repository.turnDocuments = { ...repository.turnDocuments, enabled: true, load };
  return load;
}

function externalGroup(repository: ReturnType<typeof repositories>, allowlist: string[]) {
  repository.telegram.findGroup.mockResolvedValue({
    familyId: "family-1",
    groupId: "group-1",
    messageMode: "addressed_only",
    telegramChatId: "group-101",
    toolAllowlist: allowlist,
    type: "external",
  });
}

describe("documents in the model's own request", () => {
  it("uploads a private PDF for the session and references it by its file id", async () => {
    const repository = ownerRepositories();
    const load = documentsOn(repository);

    const result = await createTelegramMessageHandler(repository)(
      telegramContext().context,
      withPdf(privateMessage("что в договоре?")),
    );

    expect(load).toHaveBeenCalledWith(
      [{ attachment: expect.objectContaining({ fileId: "pdf-1" }), role: "current" }],
      expect.any(String),
    );
    // A trusted chat has no group right to read again.
    expect(load.mock.calls[0]).toHaveLength(2);
    expect(result?.message).toEqual([
      { text: expect.stringContaining("<current_telegram_message>"), type: "text" },
      { text: TURN_DOCUMENT_LABELS.current, type: "text" },
      {
        data: { reference: { openai: "file-api-1" }, type: "reference" },
        filename: "contract.pdf",
        mediaType: "application/pdf",
        type: "file",
      },
    ]);
  });

  it("says the model reads no documents when it cannot, downloading nothing", async () => {
    const repository = ownerRepositories();
    const load = vi.fn();
    repository.turnDocuments = { ...repository.turnDocuments, enabled: false, load };

    const result = await createTelegramMessageHandler(repository)(
      telegramContext().context,
      withPdf(privateMessage("что в договоре?")),
    );

    expect(load).not.toHaveBeenCalled();
    expect(result?.context).toContain(
      TURN_DOCUMENT_REFUSALS.unsupported(TURN_DOCUMENT_WHOSE.current),
    );
  });

  it("gives an external group documents only with its right, read again live", async () => {
    const without = repositories();
    const withoutLoad = documentsOn(without);
    externalGroup(without, ["inspect_workspace_image"]);
    await createTelegramMessageHandler(without)(
      telegramContext().context,
      withPdf(groupMessage(`@${BOT_USERNAME} что тут?`)),
    );
    expect(withoutLoad).not.toHaveBeenCalled();

    const revoked = repositories();
    const revokedLoad = documentsOn(revoked);
    externalGroup(revoked, ["read_documents"]);
    revoked.turnDocuments.allowedInExternalGroup.mockResolvedValue(false);
    await createTelegramMessageHandler(revoked)(
      telegramContext().context,
      withPdf(groupMessage(`@${BOT_USERNAME} что тут?`)),
    );
    expect(revoked.turnDocuments.allowedInExternalGroup).toHaveBeenCalledWith({
      familyId: "family-1",
      groupId: "group-1",
    });
    expect(revokedLoad).not.toHaveBeenCalled();

    const granted = repositories();
    const grantedLoad = documentsOn(granted);
    externalGroup(granted, ["read_documents"]);
    await createTelegramMessageHandler(granted)(
      telegramContext().context,
      withPdf(groupMessage(`@${BOT_USERNAME} что тут?`)),
    );
    expect(grantedLoad).toHaveBeenCalledTimes(1);
    // The right is read again before each upload (review of part 2, 4 December 2026).
    const allowed = grantedLoad.mock.calls[0]?.[2] as (() => Promise<boolean>) | undefined;
    expect(allowed).toBeTypeOf("function");
    granted.turnDocuments.allowedInExternalGroup.mockResolvedValue(false);
    expect(await allowed?.()).toBe(false);
  });

  it("says a document came with the answer to Mia's pending question, downloading nothing", async () => {
    const repository = ownerRepositories();
    const load = documentsOn(repository);
    repository.hitl.authorizeReply.mockResolvedValue("authorized");
    const base = withPdf(privateMessage("вот договор"));
    const answer: TelegramMessage = {
      ...base,
      messageId: "6",
      raw: {
        ...base.raw,
        reply_to_message: {
          chat: { id: "telegram-101", type: "private" },
          date: 1_700_000_000,
          from: { first_name: "Мия", id: 7, is_bot: true },
          message_id: 5,
          text: "Пришли договор, пожалуйста",
        },
      },
      replyToMessage: {
        chat: base.chat,
        from: { firstName: "Мия", id: "7", isBot: true },
        messageId: "5",
      },
    };

    const result = await createTelegramMessageHandler(repository)(
      telegramContext().context,
      answer,
    );

    expect(load).not.toHaveBeenCalled();
    expect(result?.context).toContain(
      TURN_DOCUMENT_REFUSALS.in_answer(TURN_DOCUMENT_WHOSE.current),
    );
  });

  it("names a document over 50 pages in the turn's context", async () => {
    const repository = ownerRepositories();
    documentsOn(repository, {
      documents: [],
      refused: [{ pages: 120, reason: "pages", role: "current" }],
    });

    const result = await createTelegramMessageHandler(repository)(
      telegramContext().context,
      withPdf(privateMessage("что в книге?")),
    );

    expect(typeof result?.message).toBe("string");
    expect(result?.context).toContain(
      TURN_DOCUMENT_REFUSALS.pages(TURN_DOCUMENT_WHOSE.current, 120),
    );
  });
});
