/**
 * Deleting at DeepSeek the files of retired sessions (plan 2026-12-03, part 2).
 *
 * Constructs covered:
 * - Each due file is deleted at DeepSeek and marked deleted; a failure is marked by its code and
 *   comes back later, the others go on.
 * - Without a Files API (a protocol other than Responses) nothing is asked.
 */
import { describe, expect, it, vi } from "vitest";

import { AppError } from "../app-error.js";
import { createSessionFileCleanup } from "./session-file-cleanup.js";

const NOW = new Date("2026-12-04T12:00:00.000Z");

function repository(due: string[]) {
  return {
    dueForDeletion: vi.fn(async (_now: Date, _limit: number) => due),
    markDeleteFailed: vi.fn(async (_fileId: string, _code: string, _now: Date) => undefined),
    markDeleted: vi.fn(async (_fileId: string, _now: Date) => undefined),
  };
}

describe("session file cleanup", () => {
  it("deletes due files and marks a failure for later, going on past it", async () => {
    const files = {
      delete: vi.fn(async (fileId: string) => {
        if (fileId === "file-api-2") {
          throw new AppError("AGENT_DOCUMENT_DELETE_FAILED", "HTTP 500");
        }
      }),
      upload: vi.fn(),
    };
    const store = repository(["file-api-1", "file-api-2", "file-api-3"]);

    const outcome = await createSessionFileCleanup({
      files,
      now: () => NOW,
      repository: store,
    })();

    expect(outcome).toEqual({ deleted: 2, failed: 1 });
    expect(store.markDeleted.mock.calls.map(([fileId]) => fileId)).toEqual([
      "file-api-1",
      "file-api-3",
    ]);
    expect(store.markDeleteFailed).toHaveBeenCalledWith(
      "file-api-2",
      "AGENT_DOCUMENT_DELETE_FAILED",
      NOW,
    );
  });

  it("asks nothing without a Files API", async () => {
    const store = repository(["file-api-1"]);

    const outcome = await createSessionFileCleanup({
      files: null,
      now: () => NOW,
      repository: store,
    })();

    expect(outcome).toEqual({ deleted: 0, failed: 0 });
    expect(store.dueForDeletion).not.toHaveBeenCalled();
  });
});
