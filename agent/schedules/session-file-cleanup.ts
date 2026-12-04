/**
 * Eve tick deleting at DeepSeek the files of retired sessions, and again after a failure (plan
 * 2026-12-03, part 2; `agent/lib/sessions/session-file-cleanup.ts`).
 */
import { defineSchedule } from "eve/schedules";

import { cleanUpSessionFiles } from "../lib/sessions/session-file-cleanup.js";

export default defineSchedule({
  cron: "*/10 * * * *",
  run({ waitUntil }) {
    waitUntil(
      cleanUpSessionFiles().then(
        (outcome) => {
          if (outcome.deleted + outcome.failed > 0) {
            console.info(JSON.stringify({ code: "AGENT_SESSION_FILES_CLEANED", ...outcome }));
          }
        },
        (error: unknown) => {
          console.error(
            JSON.stringify({
              code: "AGENT_SESSION_FILES_CLEANUP_FAILED",
              error: error instanceof Error ? error.name : "UnknownError",
            }),
          );
        },
      ),
    );
  },
});
