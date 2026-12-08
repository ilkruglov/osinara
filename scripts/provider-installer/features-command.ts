/**
 * `osinara features`: the optional features of an installed server.
 *
 * Exports:
 * - `FeaturesCommandDependencies`: reading the active files, applying a change, prompts, fal check.
 * - `runFeaturesCommand`: asks about each feature with its state and applies what changed.
 *
 * Key constructs:
 * - The dialog reads the state and the public address from the active `.env`; the change itself
 *   is built again from the files active under the controller's lock, so a concurrent edit is not
 *   overwritten.
 * - The answer is the state of the files the controller wrote, not of the snapshot the dialog
 *   read: another command may have changed `.env` meanwhile. Keys never reach the terminal.
 * - Without `PUBLIC_BASE_URL` everything but switching Google on still works.
 * - Google on without a valid encryption key is a change even when the owner keeps everything: a
 *   missing key is created, an invalid one is refused.
 */
import type { HostSettingsChange, HostSettingsFiles } from "../model-config/contracts.js";
import { readEnvironmentAssignments } from "../model-config/environment.js";
import type { PromptAdapter } from "./contracts.js";
import { askFeatureChanges, type FeatureDialogDependencies } from "./features-dialog.js";
import {
  hostFeatureSettingsChange,
  readHostFeatureState,
  type HostFeatureState,
} from "./host-features.js";

export interface FeaturesCommandDependencies {
  readonly apply: (change: HostSettingsChange) => Promise<{ readonly files: HostSettingsFiles }>;
  readonly prompts: PromptAdapter;
  readonly readActive: () => Promise<HostSettingsFiles>;
  readonly validateFalKey: FeatureDialogDependencies["validateFalKey"];
}

export async function runFeaturesCommand(
  dependencies: FeaturesCommandDependencies,
): Promise<{ readonly changed: boolean; readonly features: HostFeatureState }> {
  const active = await dependencies.readActive();
  const publicBaseUrl =
    readEnvironmentAssignments(active.env, ["PUBLIC_BASE_URL"]).PUBLIC_BASE_URL || null;
  const state = readHostFeatureState(active.env);
  const change = await askFeatureChanges(state, {
    prompts: dependencies.prompts,
    publicBaseUrl,
    scope: "all",
    validateFalKey: dependencies.validateFalKey,
  });
  const googleNeedsKey = state.google && state.googleKey !== "ok";
  if (Object.keys(change).length === 0 && !googleNeedsKey) {
    return { changed: false, features: state };
  }
  const applied = await dependencies.apply(hostFeatureSettingsChange(change));
  return { changed: true, features: readHostFeatureState(applied.files.env) };
}
