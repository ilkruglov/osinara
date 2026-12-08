/**
 * Eve minute tick of the owner's notices about groups Mia was added to but nobody connected yet
 * (plan 2026-12-08-product-fixes).
 */
import { defineSchedule } from "eve/schedules";

import { dispatchGroupJoinNotices } from "../lib/telegram-group-join/group-join-notices.js";

export default defineSchedule({
  cron: "* * * * *",
  run({ waitUntil }) {
    waitUntil(
      dispatchGroupJoinNotices().catch((error: unknown) => {
        console.error(
          JSON.stringify({
            code: "AGENT_TELEGRAM_GROUP_JOIN_NOTICE_SCHEDULE_FAILED",
            error: error instanceof Error ? error.name : "UnknownError",
          }),
        );
      }),
    );
  },
});
