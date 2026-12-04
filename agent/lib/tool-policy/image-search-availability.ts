/**
 * Where `search_image` is on the surface (plan 2026-12-03, part 3; review 4 December 2026).
 *
 * Exports:
 * - `externalImageSearchGranted`: an external group gets it in an interactive turn with both the
 *   image and the search right.
 * - `trustedImageSearchAvailable`: a private or family turn gets it unless it is a scheduled run or
 *   a whisper.
 *
 * Key constructs:
 * - One rule for the tool surface, the group's rights block, the prompt and the check of authored
 *   skills: the review found the prompt naming the tool where the surface had none, and the rights
 *   block calling itself complete without it.
 * - No model configuration here: the skill lab imports the authored-skill check and has none. The
 *   configuration takes only DeepSeek, and the tool itself refuses any other provider.
 */
export function externalImageSearchGranted(
  allowed: ReadonlySet<string>,
  scheduledRun: boolean,
): boolean {
  return !scheduledRun && allowed.has("inspect_workspace_image") && allowed.has("web_search");
}

export function trustedImageSearchAvailable(turn: {
  scheduledRun: boolean;
  whisper: boolean;
}): boolean {
  return !turn.scheduledRun && !turn.whisper;
}
