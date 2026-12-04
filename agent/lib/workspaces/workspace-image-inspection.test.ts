/**
 * Persistent workspace image viewing tests.
 *
 * Constructs covered:
 * - `createWorkspaceImageInspector`: an authorized image comes back itself, typed by its bytes, for
 *   the model to see in its own request (3 December 2026: no separate vision call any more).
 * - Telegram inbox images resolve by stable message ID instead of a model-copied filename.
 * - Opaque journal attachments are downloaded and returned without a workspace write.
 * - Revoked live attachment access stops before the Telegram download.
 * - Unsupported model capability returns a stable tool result before file or provider access.
 * - Non-image and oversized files are refused as inputs the model corrects with another file.
 */
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";

import { VISION_MAX_FILE_BYTES } from "../../config.js";
import { AppError } from "../app-error.js";
import {
  createWorkspaceImageInspector,
  workspaceImageModelOutput,
} from "./workspace-image-inspection.js";
import { unsuitableImageSource } from "./workspace-image-source.js";

const auth = {
  familyId: "family-1",
  groupId: null,
  groupType: null,
  role: "owner" as const,
  telegramChatType: "private" as const,
  userId: "user-1",
};
const authorizeScope = vi.fn(async () => undefined);
/**
 * A real opaque PNG: the reader judges an image by its bytes, and the model gets it encoded anew
 * (as JPEG: it has no transparency).
 */
const PNG_BYTES = await sharp({
  create: { background: "red", channels: 3, height: 2, width: 2 },
})
  .png()
  .toBuffer();

// Repeat review, 23 November 2026: a file the reader refuses reached the model as an operation of
// unknown outcome, «do not retry»; it is an input the model corrects with another file.
const SOURCE_REFUSAL = {
  category: "input",
  correction: expect.stringContaining("другой файл"),
  field: "path",
  retryable: true,
  sideEffectStatus: "not_started",
};

describe("createWorkspaceImageInspector", () => {
  it("returns an authorized persisted image itself for the model to see", async () => {
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      readBinary: vi.fn().mockResolvedValue({
        bytes: PNG_BYTES,
        file: { mediaType: "image/png", path: "photos/calendar.png" },
        workspaceId: "workspace-1",
      }),
      readTelegramInboxAttachment: vi.fn(),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
    });

    await expect(
      inspect(auth, {
        path: "photos/calendar.png",
        scope: "personal",
      }),
    ).resolves.toMatchObject({
      image: { base64: expect.any(String), mediaType: "image/jpeg" },
      path: "photos/calendar.png",
    });
  });

  it("rejects a document instead of sending unsupported content to the vision model", async () => {
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      readBinary: vi.fn().mockResolvedValue({
        bytes: Buffer.from("document"),
        file: { mediaType: "application/pdf", path: "docs/report.pdf" },
        workspaceId: "workspace-1",
      }),
      readTelegramInboxAttachment: vi.fn(),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
    });

    await expect(
      inspect(auth, {
        path: "docs/report.pdf",
        scope: "personal",
      }),
    ).rejects.toMatchObject({
      code: "AGENT_WORKSPACE_VISION_TYPE_UNSUPPORTED",
      contract: SOURCE_REFUSAL,
    });
  });

  it("rejects an image above the native provider limit before a paid call", async () => {
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      readBinary: vi.fn().mockResolvedValue({
        bytes: new Uint8Array(VISION_MAX_FILE_BYTES + 1),
        file: { mediaType: "image/png", path: "photos/oversized.png" },
        workspaceId: "workspace-1",
      }),
      readTelegramInboxAttachment: vi.fn(),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
    });

    await expect(
      inspect(auth, {
        path: "photos/oversized.png",
        scope: "personal",
      }),
    ).rejects.toMatchObject({
      code: "AGENT_WORKSPACE_VISION_FILE_TOO_LARGE",
      contract: SOURCE_REFUSAL,
    });
  });

  // Repeat review, 23 November 2026: any image type of a workspace file went to the vision model,
  // and a TIFF failed there as the provider's fault.
  it("refuses a workspace image the vision model cannot read before a paid call", async () => {
    const tiff = await sharp({ create: { background: "red", channels: 3, height: 1, width: 1 } })
      .tiff()
      .toBuffer();
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      readBinary: vi.fn().mockResolvedValue({
        bytes: tiff,
        file: { mediaType: "image/tiff", path: "scans/page.tiff" },
        workspaceId: "workspace-1",
      }),
      readTelegramInboxAttachment: vi.fn(),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
    });

    await expect(
      inspect(auth, { path: "scans/page.tiff", scope: "personal" }),
    ).rejects.toMatchObject({
      code: "AGENT_WORKSPACE_VISION_TYPE_UNSUPPORTED",
      contract: SOURCE_REFUSAL,
    });
  });

  // Narrow final review, 23 November 2026: the vision model reads GIF (DeepSeek: JPEG, PNG, GIF and
  // WebP), and the check of the bytes above refused it, as it had not before.
  it("returns a workspace GIF", async () => {
    const gif = await sharp({ create: { background: "red", channels: 3, height: 2, width: 2 } })
      .gif()
      .toBuffer();
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      readBinary: vi.fn().mockResolvedValue({
        bytes: gif,
        file: { mediaType: "image/gif", path: "media/cat.gif" },
        workspaceId: "workspace-1",
      }),
      readTelegramInboxAttachment: vi.fn(),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
    });

    // The model gets the first frame (`model-image.ts`, 4 December 2026).
    await expect(
      inspect(auth, { path: "media/cat.gif", scope: "personal" }),
    ).resolves.toMatchObject({ image: { mediaType: "image/png" } });
  });

  // Repeat review, 4 December 2026: the same GIF opened by path and from the current message was
  // refused by attachmentId (a group album's earlier photo), before the model's scaling.
  it("returns a GIF from the group journal by attachmentId", async () => {
    const gif = await sharp({ create: { background: "red", channels: 3, height: 2, width: 2 } })
      .gif()
      .toBuffer();
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      downloadTelegramAttachment: vi.fn().mockResolvedValue(gif),
      findTelegramAttachment: vi.fn().mockResolvedValue({
        attachment: { fileId: "gif", kind: "document", mediaType: "image/gif", size: gif.length },
        chatId: "-1001",
        messageId: "41",
      }),
      readBinary: vi.fn(),
      readTelegramInboxAttachment: vi.fn(),
    });

    await expect(
      inspect(
        {
          ...auth,
          groupId: "group-1",
          groupType: "external",
          role: "external",
          telegramChatType: "supergroup",
          userId: null,
        },
        { attachmentId: "00000000-0000-4000-8000-000000000041", scope: "group" },
      ),
    ).resolves.toMatchObject({ image: { mediaType: "image/png" } });
  });

  // A file the reader passes and the model's scaling refuses is an input to correct as well.
  it("tells the model to take another file when the image does not decode", async () => {
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      readBinary: vi.fn().mockResolvedValue({
        bytes: Buffer.concat([PNG_BYTES.subarray(0, 16), Buffer.from("broken")]),
        file: { mediaType: "image/png", path: "photos/broken.png" },
        workspaceId: "workspace-1",
      }),
      readTelegramInboxAttachment: vi.fn(),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
    });

    await expect(
      inspect(auth, { path: "photos/broken.png", scope: "personal" }),
    ).rejects.toMatchObject({
      code: "AGENT_WORKSPACE_VISION_TYPE_UNSUPPORTED",
      contract: SOURCE_REFUSAL,
    });
  });

  // Repeat review, 4 December 2026: an image that took too long to decode is an input the model
  // corrects with another file, not an operation of unknown outcome.
  it("treats a decode timeout as a source to replace", () => {
    expect(
      unsuitableImageSource(
        new AppError(
          "AGENT_WORKSPACE_VISION_DECODE_TIMEOUT",
          "Изображение обрабатывалось слишком долго",
        ),
      ),
    ).toEqual({
      code: "AGENT_WORKSPACE_VISION_DECODE_TIMEOUT",
      reason: "Изображение обрабатывалось слишком долго",
    });
  });

  // Repeat reviews, 4 December 2026: while another image holds the decoder, this file is not at
  // fault, and a repeat in the same turn cannot help (the decoder is free only when the abandoned
  // work ends; the repeat guard refuses it anyway): the model works from text and says so.
  it("tells the model to go on without the image when the decoder is busy", async () => {
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      readBinary: vi.fn().mockResolvedValue({
        bytes: PNG_BYTES,
        file: { mediaType: "image/png", path: "photos/ok.png" },
        workspaceId: "workspace-1",
      }),
      readTelegramInboxAttachment: vi.fn(),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
      modelImage: vi
        .fn()
        .mockRejectedValue(
          new AppError("AGENT_WORKSPACE_VISION_BUSY", "Изображения сейчас не обрабатываются"),
        ),
    });

    await expect(inspect(auth, { path: "photos/ok.png", scope: "personal" })).rejects.toMatchObject(
      {
        code: "AGENT_WORKSPACE_VISION_BUSY",
        contract: {
          category: "dependency",
          retryable: false,
          sideEffectStatus: "not_started",
        },
      },
    );
  });

  // Review, 4 December 2026: a side over DeepSeek's 8 192 px failed the whole request.
  it("returns an image over the provider's side at the model's side", async () => {
    const wide = await sharp({
      create: { background: "red", channels: 3, height: 2, width: 8193 },
    })
      .png()
      .toBuffer();
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      readBinary: vi.fn().mockResolvedValue({
        bytes: wide,
        file: { mediaType: "image/png", path: "scans/strip.png" },
        workspaceId: "workspace-1",
      }),
      readTelegramInboxAttachment: vi.fn(),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
    });

    const result = await inspect(auth, { path: "scans/strip.png", scope: "personal" });

    if (!("image" in result)) throw new Error("expected an image");
    const meta = await sharp(Buffer.from(result.image.base64, "base64")).metadata();
    expect(meta.width).toBe(1_280);
  });

  // The storage (50 MB) and the Telegram download (20 MB) check the size before the reader does;
  // nothing has started either way (repeat review, 23 November 2026).
  it("tells the model to take another file when storage refuses its size", async () => {
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      readBinary: vi
        .fn()
        .mockRejectedValue(new AppError("AGENT_WORKSPACE_FILE_TOO_LARGE", "Файл больше 50 МБ")),
      readTelegramInboxAttachment: vi.fn(),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
    });
    await expect(inspect(auth, { path: "huge.png", scope: "personal" })).rejects.toMatchObject({
      code: "AGENT_WORKSPACE_FILE_TOO_LARGE",
      contract: SOURCE_REFUSAL,
    });
  });

  it("tells the model to take another file when the Telegram download refuses its size", async () => {
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      downloadTelegramAttachment: vi
        .fn()
        .mockRejectedValue(
          new AppError("AGENT_ATTACHMENT_DOWNLOAD_TOO_LARGE", "Файл больше 20 МБ"),
        ),
      findTelegramAttachment: vi.fn().mockResolvedValue({
        attachment: { fileId: "file-id", fileName: "scheme.png", kind: "document" },
        chatId: "-1001",
        messageId: "41",
      }),
      readBinary: vi.fn(),
      readTelegramInboxAttachment: vi.fn(),
    });
    await expect(
      inspect(
        {
          ...auth,
          groupId: "group-1",
          groupType: "external",
          role: "external",
          telegramChatType: "supergroup",
          userId: null,
        },
        {
          attachmentId: "00000000-0000-4000-8000-000000000041",
          scope: "group",
        },
      ),
    ).rejects.toMatchObject({
      code: "AGENT_ATTACHMENT_DOWNLOAD_TOO_LARGE",
      contract: { ...SOURCE_REFUSAL, field: "attachmentId" },
    });
  });

  it("resolves a Telegram image by message ID without copying its untrusted filename", async () => {
    const readTelegramInboxAttachment = vi.fn().mockResolvedValue({
      bytes: PNG_BYTES,
      file: {
        mediaType: "image/jpeg",
        path: "inbox/773/очень-длинное-имя.jpg",
        scope: "personal",
      },
      workspaceId: "workspace-1",
    });
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      readBinary: vi.fn(),
      readTelegramInboxAttachment,
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
    });

    await expect(
      inspect(auth, {
        scope: "personal",
        telegramMessageId: "773",
      }),
    ).resolves.toMatchObject({
      // Encoded anew for the model, whatever type the file was recorded with.
      image: { mediaType: "image/jpeg" },
      path: "inbox/773/очень-длинное-имя.jpg",
    });
    expect(readTelegramInboxAttachment).toHaveBeenCalledWith(auth, "personal", "773");
  });

  it("returns an opaque Telegram attachment entirely from memory", async () => {
    const downloadTelegramAttachment = vi.fn().mockResolvedValue(PNG_BYTES);
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      downloadTelegramAttachment,
      findTelegramAttachment: vi.fn().mockResolvedValue({
        attachment: {
          fileId: "secret-file-id",
          fileName: "scheme.png",
          kind: "document",
          mediaType: "image/png",
          size: 16,
        },
        chatId: "-1001",
        messageId: "41",
      }),
      readBinary: vi.fn(),
      readTelegramInboxAttachment: vi.fn(),
    });

    await expect(
      inspect(
        {
          ...auth,
          groupId: "group-1",
          groupType: "external",
          role: "external",
          telegramChatType: "supergroup",
          userId: null,
        },
        {
          attachmentId: "00000000-0000-4000-8000-000000000041",
          scope: "group",
        },
      ),
    ).resolves.toEqual({
      image: { base64: expect.any(String), mediaType: "image/jpeg" },
      scope: "group",
      source: {
        attachmentId: "00000000-0000-4000-8000-000000000041",
        kind: "document",
        mediaType: "image/png",
        size: PNG_BYTES.byteLength,
        telegramMessageId: "41",
      },
    });
    expect(downloadTelegramAttachment).toHaveBeenCalledOnce();
  });

  it("does not download bytes or call vision after live attachment access is revoked", async () => {
    const downloadTelegramAttachment = vi.fn();
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      downloadTelegramAttachment,
      findTelegramAttachment: vi
        .fn()
        .mockRejectedValue(
          new Error("AGENT_TELEGRAM_ATTACHMENT_ACCESS_REVOKED: Доступ к вложению был отозван"),
        ),
      readBinary: vi.fn(),
      readTelegramInboxAttachment: vi.fn(),
      supportsImageInput: true,
    });

    await expect(
      inspect(
        {
          ...auth,
          groupId: "group-1",
          groupType: "family_private",
          telegramChatType: "supergroup",
        },
        {
          attachmentId: "00000000-0000-4000-8000-000000000041",
          scope: "family",
        },
      ),
    ).rejects.toThrowError(/AGENT_TELEGRAM_ATTACHMENT_ACCESS_REVOKED/);
    expect(downloadTelegramAttachment).not.toHaveBeenCalled();
  });

  it("does not download bytes or call vision after the external trust zone is removed", async () => {
    const downloadTelegramAttachment = vi.fn();
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      downloadTelegramAttachment,
      findTelegramAttachment: vi
        .fn()
        .mockRejectedValue(
          new Error("AGENT_TELEGRAM_ATTACHMENT_NOT_FOUND: Trust zone группы больше не существует"),
        ),
      readBinary: vi.fn(),
      readTelegramInboxAttachment: vi.fn(),
      supportsImageInput: true,
    });

    await expect(
      inspect(
        {
          ...auth,
          groupId: "group-1",
          groupType: "external",
          role: "external",
          telegramChatType: "supergroup",
          userId: null,
        },
        {
          attachmentId: "00000000-0000-4000-8000-000000000041",
          scope: "group",
        },
      ),
    ).rejects.toThrowError(/AGENT_TELEGRAM_ATTACHMENT_NOT_FOUND/);
    expect(downloadTelegramAttachment).not.toHaveBeenCalled();
  });

  it("rejects a disguised image document before a paid vision call", async () => {
    const inspect = createWorkspaceImageInspector({
      authorizeScope,
      supportsImageInput: true,
      downloadTelegramAttachment: vi.fn().mockResolvedValue(Buffer.from("plain text")),
      findTelegramAttachment: vi.fn().mockResolvedValue({
        attachment: {
          fileId: "secret-file-id",
          fileName: "fake.png",
          kind: "document",
          mediaType: "image/png",
        },
        chatId: "-1001",
        messageId: "41",
      }),
      readBinary: vi.fn(),
      readTelegramInboxAttachment: vi.fn(),
    });

    await expect(
      inspect(
        {
          ...auth,
          groupId: "group-1",
          groupType: "external",
          role: "external",
          telegramChatType: "supergroup",
          userId: null,
        },
        {
          attachmentId: "00000000-0000-4000-8000-000000000041",
          scope: "group",
        },
      ),
    ).rejects.toMatchObject({
      code: "AGENT_WORKSPACE_VISION_TYPE_UNSUPPORTED",
      contract: { ...SOURCE_REFUSAL, field: "attachmentId" },
    });
  });

  it("reports unavailable image input without reading or downloading bytes", async () => {
    const authorizeUnavailableScope = vi.fn(async () => undefined);
    const readBinary = vi.fn();
    const readTelegramInboxAttachment = vi.fn();
    const downloadTelegramAttachment = vi.fn();
    const findTelegramAttachment = vi.fn();
    const inspect = createWorkspaceImageInspector({
      authorizeScope: authorizeUnavailableScope,
      downloadTelegramAttachment,
      findTelegramAttachment,
      readBinary,
      readTelegramInboxAttachment,
      supportsImageInput: false,
    });

    await expect(
      inspect(auth, {
        path: "photos/calendar.png",
        scope: "personal",
      }),
    ).resolves.toEqual({
      code: "AGENT_MODEL_IMAGE_INPUT_UNSUPPORTED",
      message:
        "Подключённая модель не поддерживает изображения. Опишите содержимое изображения текстом",
      supported: false,
    });
    expect(readBinary).not.toHaveBeenCalled();
    expect(readTelegramInboxAttachment).not.toHaveBeenCalled();
    expect(downloadTelegramAttachment).not.toHaveBeenCalled();
    expect(findTelegramAttachment).not.toHaveBeenCalled();
    expect(authorizeUnavailableScope).toHaveBeenCalledWith(auth, "personal");
  });

  it("preserves scope denial when image input is unavailable", async () => {
    const denied = new Error("AGENT_WORKSPACE_ACCESS_DENIED: область недоступна");
    const inspect = createWorkspaceImageInspector({
      authorizeScope: vi.fn().mockRejectedValue(denied),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
      readBinary: vi.fn(),
      readTelegramInboxAttachment: vi.fn(),
      supportsImageInput: false,
    });

    await expect(
      inspect(auth, {
        path: "photos/calendar.png",
        scope: "group",
      }),
    ).rejects.toBe(denied);
  });
});

describe("workspaceImageModelOutput", () => {
  it("gives the model the source as text and then the image itself", () => {
    expect(
      workspaceImageModelOutput({
        already_sent_to_user: "отбивка ушла",
        image: { base64: "QUJD", mediaType: "image/png" },
        path: "photos/calendar.png",
        scope: "personal",
      }),
    ).toEqual({
      type: "content",
      value: [
        {
          text: JSON.stringify({
            already_sent_to_user: "отбивка ушла",
            path: "photos/calendar.png",
            scope: "personal",
          }),
          type: "text",
        },
        {
          data: { data: "QUJD", type: "data" },
          filename: "calendar.png",
          mediaType: "image/png",
          type: "file",
        },
      ],
    });
  });

  it("leaves a result without an image as JSON", () => {
    const unsupported = { code: "AGENT_MODEL_IMAGE_INPUT_UNSUPPORTED", supported: false };
    expect(workspaceImageModelOutput(unsupported)).toEqual({ type: "json", value: unsupported });
  });
});
