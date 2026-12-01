/**
 * Model-facing Telegram group history authorization tests.
 *
 * Constructs covered:
 * - `requireTelegramGroupHistoryAuthorization`: derives group identity only from verified auth.
 * - `searchTelegramGroupHistory`: forwards bounded filters without accepting a model scope.
 * - External history exposes attachment references only for current live media capabilities.
 * - Date filters fail fast even when this boundary is called without the model schema.
 * - The tool schema and every group mode teach exact, sequential history retrieval.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import listGroupHistory from "./tools/list_group_history.js";
import { AppError } from "./app-error.js";
import { modeInstructions } from "./prompt/mode-instructions.js";
import {
  HISTORY_NUMBERS_NOTE,
  requireTelegramGroupHistoryAuthorization,
  searchTelegramGroupHistory,
} from "./telegram-group-history.js";

function context(attributes: Record<string, unknown>) {
  return {
    session: {
      auth: {
        current: {
          attributes,
          authenticator: "telegram",
          principalId: "user-1",
          principalType: "user",
        },
      },
    },
  } as never;
}

describe("Telegram group history", () => {
  it("teaches exact filter and pagination semantics in the model-facing schema", () => {
    const description = listGroupHistory.description;
    const schema = z.toJSONSchema(listGroupHistory.inputSchema as unknown as z.ZodType) as {
      properties?: Record<string, { description?: string }>;
    };

    expect(description).toContain("не семантический поиск");
    expect(description).toContain("объединяются через AND");
    expect(description).toContain("один вызов на model step");
    expect(description).toContain('{"beforeSequence":"320","limit":3}');
    expect(schema.properties?.query?.description).toContain("буквальная подстрока");
    expect(schema.properties?.participant?.description).toContain("username участника");
    expect(schema.properties?.beforeSequence?.description).toContain("строго меньше");
    expect(schema.properties?.sequenceFrom?.description).toContain("включительно");
    expect(schema.properties?.sequenceTo?.description).toContain("включительно");
    expect(schema.properties?.from?.description).toContain("включительно");
    expect(schema.properties?.to?.description).toContain("включительно");
    expect(schema.properties?.limit?.description).toContain("после применения всех фильтров");
  });

  it.each([
    ["family", modeInstructions({ environment: "family" })],
    [
      "external with granted history",
      modeInstructions({
        capabilities: new Set(["list_group_history"]),
        environment: "external",
      }),
    ],
  ] as const)(
    "forbids parallel history calls in the %s mode instructions",
    (_mode, instructions) => {
      expect(instructions).toContain("Не вызывай `list_group_history` параллельно");
      expect(instructions).toContain("дождись результата текущего вызова");
      expect(instructions).toContain("не приписывай результат другому набору фильтров");
    },
  );

  it("uses the whole current verified family group without exposing a model scope", () => {
    expect(
      requireTelegramGroupHistoryAuthorization(
        context({
          groupId: "group-1",
          groupType: "family_private",
          telegramForumTopicId: "77",
        }),
      ),
    ).toEqual({ familyId: null, groupId: "group-1", groupType: "family_private" });
  });

  it("fails closed outside a verified Telegram group", () => {
    expect(() =>
      requireTelegramGroupHistoryAuthorization(
        context({
          telegramChatType: "private",
        }),
      ),
    ).toThrowError(AppError);
    expect(() =>
      requireTelegramGroupHistoryAuthorization(
        context({
          groupId: "group-1",
          groupType: "external",
        }),
      ),
    ).toThrowError(AppError);
  });

  it("passes practical bounded filters to the repository", async () => {
    const repository = {
      search: vi.fn().mockResolvedValue({ entries: [], nextBeforeSequence: null }),
    };

    await searchTelegramGroupHistory(
      repository,
      { query: "ужин", limit: 20 },
      context({
        familyId: "family-1",
        groupId: "group-1",
        groupType: "external",
      }),
      vi.fn().mockResolvedValue(new Set(["list_group_history"])),
    );

    expect(repository.search).toHaveBeenCalledWith(
      expect.objectContaining({
        allTopics: true,
        groupId: "group-1",
        limit: 20,
        messageThreadId: null,
        query: "ужин",
      }),
    );
  });

  it("removes external attachment metadata when current live media grants are absent", async () => {
    const repository = {
      search: vi.fn().mockResolvedValue({
        entries: [
          {
            actorId: "user-1",
            actorKind: "user",
            attachment: {
              attachmentId: "attachment-1",
              fileName: "notes.md",
              kind: "document",
              mediaType: "text/markdown",
            },
            contentText: "Документ",
            messageKind: "document",
            messageThreadId: null,
            replyToSequenceId: null,
            senderDisplayName: "Участник",
            senderUsername: "member",
            sentAt: "2026-08-09T10:00:00.000Z",
            sequenceId: "10",
          },
        ],
        nextBeforeSequence: null,
      }),
    };
    const loadCapabilities = vi.fn().mockResolvedValue(new Set(["list_group_history"]));

    const result = await searchTelegramGroupHistory(
      repository,
      {},
      context({ familyId: "family-1", groupId: "group-1", groupType: "external" }),
      loadCapabilities,
    );

    expect(result.entries[0]).not.toHaveProperty("attachment");
    expect(loadCapabilities).toHaveBeenCalledWith({ familyId: "family-1", groupId: "group-1" });
  });

  it("keeps family attachment metadata without consulting the external policy", async () => {
    const repository = {
      search: vi.fn().mockResolvedValue({
        entries: [
          {
            actorId: "user-1",
            actorKind: "user",
            attachment: {
              attachmentId: "attachment-1",
              fileName: "archive.zip",
              kind: "document",
              mediaType: "application/zip",
            },
            contentText: null,
            messageKind: "document",
            messageThreadId: null,
            replyToSequenceId: null,
            senderDisplayName: "Участник",
            senderUsername: "member",
            sentAt: "2026-08-09T10:00:00.000Z",
            sequenceId: "10",
          },
        ],
        nextBeforeSequence: null,
      }),
    };
    const loadCapabilities = vi.fn();

    const result = await searchTelegramGroupHistory(
      repository,
      {},
      context({ groupId: "group-1", groupType: "family_private" }),
      loadCapabilities,
    );

    expect(result.entries[0]).toHaveProperty("attachment.attachmentId", "attachment-1");
    expect(loadCapabilities).not.toHaveBeenCalled();
  });

  // 27 November 2026: a summary read from history must not mix up who answered whom either.
  it("names the author of the message an entry answers, as the timeline does", async () => {
    const repository = {
      search: vi.fn().mockResolvedValue({
        entries: [
          {
            actorId: "bot-1",
            actorKind: "telegram_bot",
            contentText: "Зависит от задачи",
            messageKind: "text",
            messageThreadId: null,
            replyToSequenceId: "68137",
            replyToSpeaker: {
              actorKind: "user",
              senderDisplayName: "Боря",
              senderUsername: "borya_k",
            },
            senderDisplayName: "Помощница",
            senderUsername: "helper_bot",
            sentAt: "2026-11-27T10:56:58.000Z",
            sequenceId: "68139",
          },
          {
            actorId: "user-1",
            actorKind: "user",
            contentText: "без ответа",
            messageKind: "text",
            messageThreadId: null,
            replyToSequenceId: null,
            senderDisplayName: "Пух",
            senderUsername: null,
            sentAt: "2026-11-27T10:57:00.000Z",
            sequenceId: "68140",
          },
        ],
        nextBeforeSequence: null,
      }),
    };

    const result = await searchTelegramGroupHistory(
      repository,
      {},
      context({ groupId: "group-1", groupType: "family_private" }),
      vi.fn(),
    );

    // The bot is a bot here as in the timeline; it was labelled [user] before 30 November 2026.
    expect(result.entries[0]).toMatchObject({
      actor: "[telegram:bot]",
      replyToActor: "[user]",
      replyToName: "Боря (borya_k)",
      replyToSequence: "68137",
    });
    expect(result.entries[1]).not.toHaveProperty("replyToName");
    expect(result.entries[1]).not.toHaveProperty("replyToActor");
  });

  // 2 December 2026: a summary written from this result cited a sequence after nearly every point;
  // the rule in the system prompt lost to the data, so the reminder rides last in the result.
  it("ends the result with a reminder that sequence numbers are not for people", async () => {
    const repository = {
      search: vi.fn().mockResolvedValue({ entries: [], nextBeforeSequence: null }),
    };

    const result = await searchTelegramGroupHistory(
      repository,
      {},
      context({ groupId: "group-1", groupType: "family_private" }),
      vi.fn(),
    );

    expect(Object.keys(result).at(-1)).toBe("note");
    expect(result.note).toBe(HISTORY_NUMBERS_NOTE);
  });

  it("keeps only attachment classes allowed by the current external policy", async () => {
    const baseEntry = {
      actorId: "user-1",
      actorKind: "user" as const,
      contentText: null,
      messageKind: "document",
      messageThreadId: null,
      replyToSequenceId: null,
      senderDisplayName: "Участник",
      senderUsername: "member",
      sentAt: "2026-08-09T10:00:00.000Z",
    };
    const repository = {
      search: vi.fn().mockResolvedValue({
        entries: [
          {
            ...baseEntry,
            attachment: {
              attachmentId: "attachment-text",
              fileName: "notes.md",
              kind: "document",
              mediaType: "text/markdown",
            },
            sequenceId: "10",
          },
          {
            ...baseEntry,
            attachment: {
              attachmentId: "attachment-photo",
              fileName: "photo.jpg",
              kind: "photo",
              mediaType: "image/jpeg",
            },
            messageKind: "photo",
            sequenceId: "11",
          },
        ],
        nextBeforeSequence: null,
      }),
    };

    const result = await searchTelegramGroupHistory(
      repository,
      {},
      context({ familyId: "family-1", groupId: "group-1", groupType: "external" }),
      vi.fn().mockResolvedValue(new Set(["import_telegram_attachment", "list_group_history"])),
    );

    expect(result.entries[0]).toHaveProperty("attachment.attachmentId", "attachment-text");
    expect(result.entries[1]).not.toHaveProperty("attachment");
  });

  it("rejects an invalid date before querying the repository", async () => {
    const repository = { search: vi.fn() };
    const loadCapabilities = vi.fn();

    await expect(
      searchTelegramGroupHistory(
        repository,
        { from: "not-a-date" },
        context({ familyId: "family-1", groupId: "group-1", groupType: "external" }),
        loadCapabilities,
      ),
    ).rejects.toMatchObject({
      code: "AGENT_GROUP_HISTORY_DATE_INVALID",
    });
    expect(loadCapabilities).not.toHaveBeenCalled();
    expect(repository.search).not.toHaveBeenCalled();
  });
});
