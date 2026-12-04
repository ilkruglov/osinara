/**
 * Documents the model reads in its own request: tests (plan 2026-12-03, part 2).
 *
 * Constructs covered:
 * - `turnDocumentSources`: the PDF, Word or PowerPoint file of the current message and of the
 *   message it answers; nothing for a photo, text or another file.
 * - `loadTurnDocuments`: a document within 50 pages is uploaded and recorded for its session; a
 *   longer one, an old DOC or PPT, an unreadable one and one that could not be had are named with
 *   their reason, never silently dropped; the upload happens only for what goes into the request.
 * - `turnDocumentParts`: each document after a line saying whose it is, referenced by its file id,
 *   which the AI SDK sends as `input_file`.
 * - `documentsContext`: one context line for the documents that did not come, each naming whose
 *   document it is (the answer to Mia's question included).
 * - A count that failed in its own process (time or memory) is named unreadable; nothing is
 *   uploaded. Once the external group's right is gone before an upload, no document goes in.
 * - A long file name is cut without splitting a character.
 */
import { parseTelegramUpdate, type TelegramMessage } from "eve/channels/telegram";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";

import { AppError } from "../app-error.js";
import { documentInfo } from "./document-pages.js";
import {
  TURN_DOCUMENT_LABELS,
  TURN_DOCUMENT_REFUSALS,
  TURN_DOCUMENT_WHOSE,
  documentsContext,
  loadTurnDocuments,
  turnDocumentParts,
  turnDocumentSources,
} from "./telegram-turn-documents.js";

function message(fields: Record<string, unknown>): TelegramMessage {
  const update = parseTelegramUpdate({
    message: {
      chat: { id: 7, type: "private" },
      date: 1_800_000_000,
      from: { first_name: "Женя", id: 7, is_bot: false },
      message_id: 10,
      ...fields,
    },
    update_id: 1,
  });
  if (update?.kind !== "message") throw new Error("fixture is not a message");
  return update.message;
}

const PDF_DOCUMENT = {
  file_id: "pdf",
  file_name: "contract.pdf",
  file_unique_id: "p",
  mime_type: "application/pdf",
};

async function pdf(pages: number): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  for (let page = 0; page < pages; page += 1) document.addPage([100, 100]);
  return await document.save();
}

function dependencies(bytes: Uint8Array | Error) {
  return {
    download: vi.fn(async () => {
      if (bytes instanceof Error) throw bytes;
      return bytes;
    }),
    inspect: vi.fn(async (document: Uint8Array) => ({ info: await documentInfo(document) })),
    record: vi.fn(async (_file: { expiresAt: Date; fileId: string }) => undefined),
    upload: vi.fn(async () => ({
      expiresAt: new Date("2027-01-03T12:00:00.000Z"),
      fileId: "file-api-1",
    })),
  };
}

describe("turn documents", () => {
  it("takes the office document of the current message and of the one it answers", () => {
    const current = message({
      document: PDF_DOCUMENT,
      reply_to_message: {
        chat: { id: 7, type: "private" },
        date: 1_800_000_000,
        document: { ...PDF_DOCUMENT, file_id: "deck", file_name: "deck.pptx", mime_type: "x" },
        message_id: 9,
      },
    });
    const replyTarget = message({
      document: { ...PDF_DOCUMENT, file_id: "deck", file_name: "deck.pptx", mime_type: "x" },
      message_id: 9,
    });

    expect(turnDocumentSources(current, replyTarget)).toEqual([
      { attachment: expect.objectContaining({ fileId: "pdf" }), role: "current" },
      { attachment: expect.objectContaining({ fileId: "deck" }), role: "reply" },
    ]);
    expect(turnDocumentSources(message({ text: "привет" }), null)).toEqual([]);
    expect(
      turnDocumentSources(
        message({ document: { ...PDF_DOCUMENT, file_name: "a.zip", mime_type: "x" } }),
        null,
      ),
    ).toEqual([]);
  });

  it("uploads a document within 50 pages and records it for the session", async () => {
    const deps = dependencies(await pdf(3));

    const loaded = await loadTurnDocuments(
      [
        {
          attachment: { fileId: "pdf", fileName: "contract.pdf", kind: "document" },
          role: "current",
        },
      ],
      deps,
    );

    expect(loaded).toEqual({
      documents: [
        {
          fileId: "file-api-1",
          filename: "contract.pdf",
          mediaType: "application/pdf",
          role: "current",
        },
      ],
      refused: [],
    });
    expect(deps.upload).toHaveBeenCalledWith(
      expect.objectContaining({ filename: "contract.pdf", mediaType: "application/pdf" }),
    );
    expect(deps.record).toHaveBeenCalledWith({
      expiresAt: new Date("2027-01-03T12:00:00.000Z"),
      fileId: "file-api-1",
    });
  });

  it("names a longer document, an old DOC and an unreadable one, uploading none of them", async () => {
    const compoundFile = Buffer.alloc(1024);
    Buffer.from("d0cf11e0a1b11ae1", "hex").copy(compoundFile);
    const cases: [Uint8Array, string][] = [
      [await pdf(51), "pages"],
      [new Uint8Array(compoundFile), "legacy"],
      [new TextEncoder().encode("%PDF-1.7 broken"), "unreadable"],
    ];
    for (const [bytes, reason] of cases) {
      const deps = dependencies(bytes);
      const loaded = await loadTurnDocuments(
        [{ attachment: { fileId: "f", fileName: "a.pdf", kind: "document" }, role: "reply" }],
        deps,
      );

      expect(loaded.documents).toEqual([]);
      expect(loaded.refused).toEqual([expect.objectContaining({ reason, role: "reply" })]);
      expect(deps.upload).not.toHaveBeenCalled();
    }
  });

  it("names a document that could not be had, by download or by DeepSeek", async () => {
    const failedDownload = await loadTurnDocuments(
      [{ attachment: { fileId: "f", fileName: "a.pdf", kind: "document" }, role: "current" }],
      dependencies(new AppError("AGENT_ATTACHMENT_DOWNLOAD_FAILED", "сбой")),
    );
    expect(failedDownload.refused).toEqual([{ reason: "unavailable", role: "current" }]);

    const busy = dependencies(await pdf(1));
    busy.upload.mockRejectedValue(new AppError("AGENT_DOCUMENT_UPLOAD_BUSY", "занят"));
    const loaded = await loadTurnDocuments(
      [{ attachment: { fileId: "f", fileName: "a.pdf", kind: "document" }, role: "current" }],
      busy,
    );
    expect(loaded.refused).toEqual([{ reason: "busy", role: "current" }]);
    expect(busy.record).not.toHaveBeenCalled();
  });

  it("references each document by its file id after a line saying whose it is", () => {
    expect(
      turnDocumentParts([
        {
          fileId: "file-api-1",
          filename: "contract.pdf",
          mediaType: "application/pdf",
          role: "current",
        },
      ]),
    ).toEqual([
      { text: TURN_DOCUMENT_LABELS.current, type: "text" },
      {
        data: { reference: { openai: "file-api-1" }, type: "reference" },
        filename: "contract.pdf",
        mediaType: "application/pdf",
        type: "file",
      },
    ]);
  });

  it("gives one context line for the documents that did not come", () => {
    expect(documentsContext({ documents: [], refused: [] })).toBeNull();
    const line = documentsContext({
      documents: [],
      refused: [
        { pages: 120, reason: "pages", role: "current" },
        { reason: "legacy", role: "reply" },
      ],
    });
    expect(line?.split("\n")).toHaveLength(2);
  });

  // Review of part 2, 4 December 2026: the line said "attached to this answer" for any role, and
  // two documents gave the same line twice.
  it("names whose document came with the answer to Mia's question", () => {
    const line = documentsContext({
      documents: [],
      refused: [
        { reason: "in_answer", role: "current" },
        { reason: "in_answer", role: "reply" },
      ],
    });

    const [current, reply] = line?.split("\n") ?? [];
    expect(current).toBe(TURN_DOCUMENT_REFUSALS.in_answer(TURN_DOCUMENT_WHOSE.current));
    expect(reply).toBe(TURN_DOCUMENT_REFUSALS.in_answer(TURN_DOCUMENT_WHOSE.reply));
    expect(current).not.toBe(reply);
  });

  it("names a document whose count failed in its own process unreadable, uploading nothing", async () => {
    const deps = dependencies(await pdf(1));
    deps.inspect.mockResolvedValue({ failed: "timeout" } as never);

    const loaded = await loadTurnDocuments(
      [{ attachment: { fileId: "f", fileName: "a.pdf", kind: "document" }, role: "current" }],
      deps,
    );

    expect(loaded).toEqual({ documents: [], refused: [{ reason: "unreadable", role: "current" }] });
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("puts no document in once the group's right is gone before an upload", async () => {
    const deps = dependencies(await pdf(1));
    const allowed = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);

    const loaded = await loadTurnDocuments(
      [
        { attachment: { fileId: "a", fileName: "a.pdf", kind: "document" }, role: "current" },
        { attachment: { fileId: "b", fileName: "b.pdf", kind: "document" }, role: "reply" },
      ],
      { ...deps, allowed },
    );

    expect(loaded).toEqual({ documents: [], refused: [] });
    expect(deps.upload).toHaveBeenCalledTimes(1);
  });

  it("cuts a long file name without splitting a character", async () => {
    const deps = dependencies(await pdf(1));

    const loaded = await loadTurnDocuments(
      [
        {
          attachment: { fileId: "f", fileName: `${"а".repeat(199)}📄.pdf`, kind: "document" },
          role: "current",
        },
      ],
      deps,
    );

    // A lone half of a surrogate pair does not survive UTF-8: it comes back as U+FFFD.
    const filename = loaded.documents[0]?.filename ?? "";
    expect(Buffer.from(filename, "utf8").toString("utf8")).toBe(filename);
  });
});
