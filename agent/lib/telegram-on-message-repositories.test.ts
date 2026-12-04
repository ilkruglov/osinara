/**
 * Production wiring of the Telegram message handler's turn images.
 *
 * Constructs covered:
 * - `turnImages.allowedInExternalGroup` reads the group's live tool policy and answers by the image
 *   right: the handler's tests stub this dependency, so a wiring that always allowed passed them
 *   (repeat review, 4 December 2026).
 * - `turnDocuments.load` hands the external group's live right and the page count in a process of
 *   its own to `loadTurnDocuments`: the handler's tests stub `load`, so a wiring that dropped
 *   either passed them (repeat review of part 2, 4 December 2026).
 */
import { describe, expect, it, vi } from "vitest";

const loadCurrentExternalGroupCapabilities = vi.fn();
vi.mock("./tool-policy/external-group-live-policy.js", () => ({
  loadCurrentExternalGroupCapabilities,
}));

const loadTurnDocuments = vi.fn(async () => ({ documents: [], refused: [] }));
vi.mock("./attachments/telegram-turn-documents.js", async (original) => ({
  ...(await original<typeof import("./attachments/telegram-turn-documents.js")>()),
  loadTurnDocuments,
}));

const { productionTelegramMessageRepositories } =
  await import("./telegram-on-message-repositories.js");
const { documentInfoReader } = await import("./attachments/document-info-process.js");

describe("production turn images", () => {
  it("allows images in an external group only with its live image right", async () => {
    const group = { familyId: "family-1", groupId: "group-1" };
    loadCurrentExternalGroupCapabilities
      .mockResolvedValueOnce(new Set(["inspect_workspace_image", "web_search"]))
      .mockResolvedValueOnce(new Set(["web_search"]));

    await expect(
      productionTelegramMessageRepositories.turnImages.allowedInExternalGroup(group),
    ).resolves.toBe(true);
    await expect(
      productionTelegramMessageRepositories.turnImages.allowedInExternalGroup(group),
    ).resolves.toBe(false);
    expect(loadCurrentExternalGroupCapabilities).toHaveBeenCalledWith(group);
  });
});

describe("production turn documents", () => {
  it("hands the live right and the separate page count to the loader", async () => {
    const allowed = vi.fn(async () => true);
    const sources = [
      {
        attachment: { fileId: "pdf-1", fileName: "a.pdf", kind: "document" as const },
        role: "current" as const,
      },
    ];

    expect(productionTelegramMessageRepositories.turnDocuments.enabled).toBe(true);
    await productionTelegramMessageRepositories.turnDocuments.load(sources, "session-1", allowed);

    expect(loadTurnDocuments).toHaveBeenCalledWith(
      sources,
      expect.objectContaining({ allowed, inspect: documentInfoReader }),
    );
  });
});
