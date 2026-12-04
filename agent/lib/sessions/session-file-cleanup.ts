/**
 * Deleting at DeepSeek the files of retired sessions (plan 2026-12-03, part 2).
 *
 * Exports:
 * - `createSessionFileCleanup`: one pass over the files due for deletion (of a retired or deleted
 *   session, or expired); a failure is marked by its code and tried again later.
 * - `cleanUpSessionFiles`: the production pass, run by `agent/schedules/session-file-cleanup.ts`.
 */
import { isAppError } from "../app-error.js";
import type { DeepSeekFilesClient } from "../deepseek/deepseek-files.js";
import { deepSeekFiles } from "../model-registry.js";
import { sessionFileRepository } from "./session-file-repository.js";

/** Files deleted in one pass; the rest wait for the next one. */
const FILES_PER_PASS = 50;

export function createSessionFileCleanup(dependencies: {
  files: Pick<DeepSeekFilesClient, "delete"> | null;
  now: () => Date;
  repository: Pick<
    typeof sessionFileRepository,
    "dueForDeletion" | "markDeleteFailed" | "markDeleted"
  >;
}) {
  return async (): Promise<{ deleted: number; failed: number }> => {
    const { files, now, repository } = dependencies;
    if (files === null) return { deleted: 0, failed: 0 };
    let deleted = 0;
    let failed = 0;
    for (const fileId of await repository.dueForDeletion(now(), FILES_PER_PASS)) {
      try {
        await files.delete(fileId);
        await repository.markDeleted(fileId, now());
        deleted += 1;
      } catch (error) {
        const code = isAppError(error)
          ? error.code
          : error instanceof Error
            ? error.name
            : "UnknownError";
        await repository.markDeleteFailed(fileId, code, now());
        failed += 1;
      }
    }
    return { deleted, failed };
  };
}

export const cleanUpSessionFiles = createSessionFileCleanup({
  files: deepSeekFiles,
  now: () => new Date(),
  repository: sessionFileRepository,
});
