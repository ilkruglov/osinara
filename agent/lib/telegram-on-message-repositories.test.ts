/**
 * Production wiring of the Telegram message handler's turn images.
 *
 * Constructs covered:
 * - `turnImages.allowedInExternalGroup` reads the group's live tool policy and answers by the image
 *   right: the handler's tests stub this dependency, so a wiring that always allowed passed them
 *   (repeat review, 4 December 2026).
 */
import { describe, expect, it, vi } from "vitest";

const loadCurrentExternalGroupCapabilities = vi.fn();
vi.mock("./tool-policy/external-group-live-policy.js", () => ({
  loadCurrentExternalGroupCapabilities,
}));

const { productionTelegramMessageRepositories } =
  await import("./telegram-on-message-repositories.js");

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
