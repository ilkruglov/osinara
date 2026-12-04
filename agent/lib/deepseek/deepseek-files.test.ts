/**
 * DeepSeek Files API client (api-docs.deepseek.com/guides/files_api, document_parsing).
 *
 * Constructs covered:
 * - An upload sends the document for layout parsing with the longest lifetime the API takes (30
 *   days from creation) and returns its id and expiry.
 * - The documented statuses become stable codes: an unreadable or protected file is the person's
 *   input, a busy or failing service is DeepSeek's; the provider's message is not passed on.
 * - A delete of a file DeepSeek no longer has counts as done.
 */
import { describe, expect, it, vi } from "vitest";

import { isAppError } from "../app-error.js";
import { DOCUMENT_FILE_LIFETIME_SECONDS, createDeepSeekFilesClient } from "./deepseek-files.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

function client(response: Response) {
  const fetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => response);
  return {
    fetch,
    files: createDeepSeekFilesClient({
      apiKey: "model-secret",
      baseUrl: "https://api.deepseek.com",
      fetch,
    }),
  };
}

describe("DeepSeek Files API client", () => {
  it("uploads a document for layout parsing with a 30-day lifetime", async () => {
    const { fetch, files } = client(
      jsonResponse(200, {
        bytes: 3,
        created_at: 1_796_330_717,
        expires_at: 1_798_922_717,
        filename: "contract.pdf",
        id: "file-api-1",
        object: "file",
        purpose: "rich_layout_recognition",
      }),
    );

    const uploaded = await files.upload({
      bytes: new Uint8Array([1, 2, 3]),
      filename: "contract.pdf",
      mediaType: "application/pdf",
    });

    expect(uploaded).toEqual({ expiresAt: new Date(1_798_922_717_000), fileId: "file-api-1" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.deepseek.com/files");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer model-secret");
    const form = init?.body;
    if (!(form instanceof FormData)) throw new Error("expected a form");
    expect(form.get("purpose")).toBe("rich_layout_recognition");
    expect(form.get("expires_after[anchor]")).toBe("created_at");
    expect(form.get("expires_after[seconds]")).toBe(String(DOCUMENT_FILE_LIFETIME_SECONDS));
    expect(DOCUMENT_FILE_LIFETIME_SECONDS).toBe(2_592_000);
    const file = form.get("file");
    expect(file instanceof Blob && file.type).toBe("application/pdf");
  });

  it.each([
    [400, "AGENT_DOCUMENT_UNREADABLE"],
    [413, "AGENT_DOCUMENT_TOO_LARGE"],
    [429, "AGENT_DOCUMENT_UPLOAD_BUSY"],
    [503, "AGENT_DOCUMENT_UPLOAD_BUSY"],
    [408, "AGENT_DOCUMENT_UPLOAD_FAILED"],
    [504, "AGENT_DOCUMENT_UPLOAD_FAILED"],
    [500, "AGENT_DOCUMENT_UPLOAD_FAILED"],
  ])("turns status %i into %s, without the provider's message", async (status, code) => {
    const { files } = client(
      jsonResponse(status, { error: { message: "secret detail from the provider" } }),
    );

    const error = await files
      .upload({ bytes: new Uint8Array([1]), filename: "a.pdf", mediaType: "application/pdf" })
      .catch((caught: unknown) => caught);

    expect(isAppError(error) && error.code).toBe(code);
    expect(String(error)).not.toContain("secret detail");
  });

  it("refuses an upload answer without a file id", async () => {
    const { files } = client(jsonResponse(200, { object: "file" }));

    const error = await files
      .upload({ bytes: new Uint8Array([1]), filename: "a.pdf", mediaType: "application/pdf" })
      .catch((caught: unknown) => caught);

    expect(isAppError(error) && error.code).toBe("AGENT_DOCUMENT_UPLOAD_FAILED");
  });

  it("deletes a file and counts one DeepSeek no longer has as deleted", async () => {
    const deleted = client(jsonResponse(200, { deleted: true, id: "file-api-1", object: "file" }));
    await deleted.files.delete("file-api-1");
    const [url, init] = deleted.fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.deepseek.com/files/file-api-1");
    expect(init?.method).toBe("DELETE");

    await expect(
      client(jsonResponse(404, { error: { message: "no such file" } })).files.delete("file-api-2"),
    ).resolves.toBeUndefined();
    await expect(client(jsonResponse(500, {})).files.delete("file-api-3")).rejects.toMatchObject({
      code: "AGENT_DOCUMENT_DELETE_FAILED",
    });
  });
});
