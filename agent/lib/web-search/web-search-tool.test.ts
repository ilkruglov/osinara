/**
 * The same search and page-reading executors are reachable in trusted chats and live-authorized
 * external groups; both go to DeepSeek's tool APIs (plan 2026-12-03, part 3).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "eve/tools";
import { AppError } from "../app-error.js";
import type { ExternalGroupToolName } from "../tool-policy/group-tool-catalog.js";

const policy = vi.hoisted(() => ({
  loadCurrentExternalGroupCapabilities: vi.fn(),
  authorizeCurrentExternalGroupCapability: vi.fn(),
}));
vi.mock("../tool-policy/external-group-live-policy.js", () => policy);
const inspected = vi.hoisted(() => ({
  inspectWorkspaceImage: vi.fn(async () => ({
    image: { base64: "QUJD", mediaType: "image/jpeg" },
    scope: "personal",
  })),
}));
vi.mock("../workspaces/workspace-image-inspection.js", async (original) => ({
  ...(await original<typeof import("../workspaces/workspace-image-inspection.js")>()),
  inspectWorkspaceImage: inspected.inspectWorkspaceImage,
}));
import { buildModeToolSurface } from "../tool-policy/mode-tool-surface.js";
import { buildMemoryReviewToolSurface } from "../memory-review/memory-review-tool-surface.js";

function context(environment: "private" | "family" | "external", attributes = {}): ToolContext {
  return {
    abortSignal: new AbortController().signal,
    session: {
      id: "search-session",
      turn: { id: crypto.randomUUID() },
      auth: {
        initiator: null,
        current: {
          authenticator: "telegram",
          principalId: "user-1",
          principalType: "user",
          attributes: {
            familyId: "family-1",
            role: environment === "external" ? "external" : "owner",
            telegramActorId: "101",
            telegramActorKind: "telegram_user",
            telegramUserId: "101",
            telegramChatType: environment === "private" ? "private" : "supergroup",
            memoryScopes:
              environment === "private"
                ? ["personal", "family"]
                : [environment === "family" ? "family" : "group"],
            ...(environment === "private"
              ? {}
              : {
                  groupId: "group-1",
                  groupType: environment === "family" ? "family_private" : "external",
                }),
            toolAllowlist: ["web_search"],
            ...attributes,
          },
        },
      },
    },
  } as unknown as ToolContext;
}
const searchResponse = {
  results: [{ summary: "Документация Eve", title: "Eve", url: "https://eve.dev/docs" }],
};
const imageSearchResponse = {
  object: "response",
  output: [
    {
      action: {
        queries: [],
        sources: [
          { title: "Мона Лиза", type: "url", url: "https://ru.wikipedia.org/wiki/Mona_Lisa" },
        ],
        type: "search",
      },
      id: "srvtoolu_is_1",
      kind: "image_search",
      status: "completed",
      type: "web_search_call",
    },
    {
      content: [{ annotations: [], text: "Это Мона Лиза.", type: "output_text" }],
      role: "assistant",
      type: "message",
    },
  ],
  status: "completed",
  usage: { server_tool_use: { tool_image_search: 1 } },
};
const fetch = vi.fn(async (url: unknown) =>
  String(url).endsWith("/v1/tools/fetch")
    ? Response.json({ content: "# Eve", title: "Eve" })
    : String(url).endsWith("/responses")
      ? Response.json(imageSearchResponse)
      : Response.json(searchResponse),
);
beforeEach(() => {
  vi.clearAllMocks();
  policy.loadCurrentExternalGroupCapabilities.mockResolvedValue(new Set(["web_search"]));
  policy.authorizeCurrentExternalGroupCapability.mockResolvedValue(undefined);
  vi.stubEnv("MODEL_API_KEY", "test-deepseek-key");
  vi.stubGlobal("fetch", fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("web_search execution surface", () => {
  it.each(["private", "family", "external"] as const)(
    "executes a real function definition in %s mode",
    async (environment) => {
      const surface =
        environment === "external"
          ? buildModeToolSurface({ environment, capabilities: new Set(["web_search"]) })
          : buildModeToolSurface({ environment });
      await expect(
        surface.web_search!.execute(
          { query: "Eve documentation", maxResults: 5 },
          context(environment),
        ),
      ).resolves.toMatchObject({ results: [{ title: "Eve", url: "https://eve.dev/docs" }] });
      expect(fetch).toHaveBeenCalledTimes(1);
      if (environment === "external")
        expect(policy.authorizeCurrentExternalGroupCapability).toHaveBeenCalledWith(
          { familyId: "family-1", groupId: "group-1" },
          "web_search",
        );
    },
  );

  it("rechecks a grant revoked after the descriptor was built", async () => {
    const surface = buildModeToolSurface({
      environment: "external",
      capabilities: new Set(["web_search"]),
    });
    policy.authorizeCurrentExternalGroupCapability.mockRejectedValue(
      new AppError("AGENT_GROUP_TOOL_FORBIDDEN", "Отозвано"),
    );
    await expect(
      surface.web_search!.execute({ query: "test", maxResults: 5 }, context("external")),
    ).rejects.toThrow(/AGENT_GROUP_TOOL_FORBIDDEN/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["no-grant", "scheduled", "review"])(
    "blocks search without network in %s mode",
    async (mode) => {
      const surface =
        mode === "review"
          ? buildMemoryReviewToolSurface()
          : buildModeToolSurface({
              environment: "external",
              capabilities: new Set(mode === "no-grant" ? [] : ["web_search"]),
              scheduledRun: mode === "scheduled",
            });
      await expect(
        surface.web_search!.execute({ query: "test", maxResults: 5 }, context("external")),
      ).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("keeps a trusted descriptor from executing during a later silent review", async () => {
    const surface = buildModeToolSurface({ environment: "private" });
    await expect(
      surface.web_search!.execute(
        { query: "test", maxResults: 5 },
        context("private", { memoryReviewMode: "background" }),
      ),
    ).rejects.toThrow(/AGENT_WEB_SEARCH_FORBIDDEN/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("web_fetch execution surface", () => {
  it.each(["private", "family", "external"] as const)(
    "reads the page through the Fetch API in %s mode",
    async (environment) => {
      const surface =
        environment === "external"
          ? buildModeToolSurface({ environment, capabilities: new Set(["web_fetch"]) })
          : buildModeToolSurface({ environment });

      // A page of its own per mode: a page read in the last 10 minutes is not read again.
      const url = `https://eve.dev/docs/${environment}`;
      await expect(
        surface.web_fetch!.execute({ url }, context(environment)),
      ).resolves.toMatchObject({ content: "# Eve", title: "Eve", url });

      expect(fetch).toHaveBeenCalledWith(
        "https://api.deepseek.com/v1/tools/fetch",
        expect.objectContaining({ body: JSON.stringify({ url }) }),
      );
      if (environment === "external")
        expect(policy.authorizeCurrentExternalGroupCapability).toHaveBeenCalledWith(
          { familyId: "family-1", groupId: "group-1" },
          "web_fetch",
        );
    },
  );

  it.each(["revoked", "no-grant", "review"])(
    "reads nothing without a live grant or in a silent review (%s)",
    async (mode) => {
      if (mode === "revoked") {
        policy.authorizeCurrentExternalGroupCapability.mockRejectedValue(
          new AppError("AGENT_GROUP_TOOL_FORBIDDEN", "Отозвано"),
        );
      }
      const surface =
        mode === "review"
          ? buildMemoryReviewToolSurface()
          : buildModeToolSurface({
              environment: "external",
              capabilities: new Set(mode === "no-grant" ? [] : ["web_fetch"]),
            });

      await expect(
        surface.web_fetch!.execute({ url: "https://eve.dev/docs" }, context("external")),
      ).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("keeps a trusted descriptor from reading during a later silent review", async () => {
    const surface = buildModeToolSurface({ environment: "private" });

    await expect(
      surface.web_fetch!.execute(
        { url: "https://eve.dev/docs" },
        context("private", { memoryReviewMode: "background" }),
      ),
    ).rejects.toThrow(/AGENT_WEB_FETCH_FORBIDDEN/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("search_image execution surface", () => {
  const input = { scope: "personal", telegramMessageId: "773" };

  it.each(["private", "family"] as const)(
    "searches by the picture in %s mode",
    async (environment) => {
      const surface = buildModeToolSurface({ environment });

      await expect(surface.search_image!.execute(input, context(environment))).resolves.toEqual({
        answer: "Это Мона Лиза.",
        found: true,
        sources: [
          { site: null, title: "Мона Лиза", url: "https://ru.wikipedia.org/wiki/Mona_Lisa" },
        ],
      });
      expect(fetch).toHaveBeenCalledWith("https://api.deepseek.com/responses", expect.anything());
    },
  );

  it("is in an external group only with both the image and the search right, read again live", async () => {
    const partial: ExternalGroupToolName[][] = [["inspect_workspace_image"], ["web_search"], []];
    for (const rights of partial) {
      const surface = buildModeToolSurface({
        capabilities: new Set(rights),
        environment: "external",
      });
      expect(surface.search_image).toBeUndefined();
    }
    const surface = buildModeToolSurface({
      capabilities: new Set(["inspect_workspace_image", "web_search"]),
      environment: "external",
    });

    await surface.search_image!.execute({ ...input, scope: "group" }, context("external"));
    expect(policy.authorizeCurrentExternalGroupCapability).toHaveBeenCalledWith(
      { familyId: "family-1", groupId: "group-1" },
      "inspect_workspace_image",
      { alsoRequired: ["web_search"] },
    );

    policy.authorizeCurrentExternalGroupCapability.mockRejectedValue(
      new AppError("AGENT_GROUP_TOOL_FORBIDDEN", "Отозвано"),
    );
    fetch.mockClear();
    await expect(
      surface.search_image!.execute({ ...input, scope: "group" }, context("external")),
    ).rejects.toThrow(/AGENT_GROUP_TOOL_FORBIDDEN/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("is absent from scheduled runs and refuses a silent review", async () => {
    expect(
      buildModeToolSurface({ environment: "private", scheduledRun: true }).search_image,
    ).toBeUndefined();
    expect(
      buildModeToolSurface({
        capabilities: new Set(["inspect_workspace_image", "web_search"]),
        environment: "external",
        scheduledRun: true,
      }).search_image,
    ).toBeUndefined();
    expect(buildMemoryReviewToolSurface().search_image).toBeUndefined();

    await expect(
      buildModeToolSurface({ environment: "private" }).search_image!.execute(
        input,
        context("private", { memoryReviewMode: "background" }),
      ),
    ).rejects.toThrow(/AGENT_IMAGE_SEARCH_FORBIDDEN/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
