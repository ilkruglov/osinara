/**
 * The rule to confirm who or what is in a picture with `search_image` (plan 2026-12-03, part 3;
 * review 4 December 2026).
 *
 * Construct covered:
 * - The rule stands only where the tool is on the surface: interactive private and family turns,
 *   and external turns with both the image and the search right; never in a scheduled run or a
 *   whisper, whose surfaces have no `search_image`.
 */
import { describe, expect, it } from "vitest";

import { IMAGE_SEARCH_RULE } from "./common-fragments.js";
import { modeInstructions } from "./mode-instructions.js";

const BOTH = new Set(["inspect_workspace_image", "web_search"] as const);

describe("the search_image rule", () => {
  it("stands in interactive trusted turns and in external ones with both rights", () => {
    expect(modeInstructions({ environment: "private" })).toContain(IMAGE_SEARCH_RULE);
    expect(modeInstructions({ environment: "family" })).toContain(IMAGE_SEARCH_RULE);
    expect(modeInstructions({ capabilities: BOTH, environment: "external" })).toContain(
      IMAGE_SEARCH_RULE,
    );
  });

  it("is absent from scheduled runs, whispers and a group without the search right", () => {
    expect(modeInstructions({ environment: "private", scheduledRun: true })).not.toContain(
      IMAGE_SEARCH_RULE,
    );
    expect(modeInstructions({ environment: "family", scheduledRun: true })).not.toContain(
      IMAGE_SEARCH_RULE,
    );
    expect(modeInstructions({ environment: "family", whisper: true })).not.toContain(
      IMAGE_SEARCH_RULE,
    );
    expect(
      modeInstructions({ capabilities: BOTH, environment: "external", scheduledRun: true }),
    ).not.toContain(IMAGE_SEARCH_RULE);
    expect(
      modeInstructions({
        capabilities: new Set(["inspect_workspace_image"] as const),
        environment: "external",
      }),
    ).not.toContain(IMAGE_SEARCH_RULE);
  });
});
