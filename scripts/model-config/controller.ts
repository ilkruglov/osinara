/**
 * Root-owned atomic model configuration transaction.
 *
 * Exports:
 * - `applyHostSettings`: builds one change of the model config and `.env` from the active files,
 *   then validates, preflights, activates its services, and rolls back the same services.
 * - `applyModelConfiguration`: the model selection and its credentials as one such change.
 * - `getCurrentModelSelection`: returns the active provider/model selection for CLI output.
 * - `getModelConfigStatus`: returns selection and credential presence without secret values.
 * - `readHostSettings`: the active model config and `.env` after recovery, for a dialog to read.
 * - `runExclusively`: runs an operation that recreates services (`osinara restart`) under both
 *   locks after recovery, so it never meets an update or a change half done.
 *
 * Key constructs:
 * - Durable recovery restores journaled previous bytes before every command and recreates the
 *   services the interrupted change named.
 * - A change or a recovery holds the deploy controller's lock too: an update stops and replaces
 *   the same services (Codex review of plan 2026-12-06-installer-and-commands). Reading the
 *   configuration needs only the controller's own lock.
 * - Lock execution preserves the primary transaction error over cleanup failures.
 */
import type {
  ApplyModelConfigurationInput,
  HostService,
  HostSettingsChange,
  HostSettingsFiles,
  ModelConfigDependencies,
  ModelConfigStatus,
  ModelSelection,
  StagedFile,
} from "./contracts.js";
import { buildModelEnvironment, readModelCredentialPresence } from "./environment.js";
import { ModelConfigError, modelConfigError } from "./errors.js";
import type { ModelProviderConfig } from "../../agent/lib/model-provider-config-schema.js";
import { parseModelProviderConfigBytes, toModelSelection } from "./schema.js";
import {
  createTransactionJournal,
  parseTransactionJournal,
  serializeTransactionJournal,
  withJournalPhase,
} from "./transaction-journal.js";
import type { ModelConfigTransactionJournal } from "./transaction-journal.js";

const CONFIG_MODE = 0o644;
const ENV_MODE = 0o600;

// The installer writes the model config 0644; an update may leave it 0600, which `status` and
// `doctor` accept too. Files written here are always CONFIG_MODE.
const ACCEPTED_CONFIG_MODES = [CONFIG_MODE, 0o600];

async function assertManagedState(dependencies: ModelConfigDependencies): Promise<void> {
  await dependencies.assertRoot();
  await dependencies.files.assertManagedFile(dependencies.paths.configPath, ACCEPTED_CONFIG_MODES);
  await dependencies.files.assertManagedFile(dependencies.paths.envPath, [ENV_MODE]);
}

async function stagePair(
  dependencies: ModelConfigDependencies,
  configBytes: Buffer,
  envBytes: Buffer,
): Promise<readonly [StagedFile, StagedFile]> {
  const config = await dependencies.files.stage(
    dependencies.paths.configPath,
    configBytes,
    CONFIG_MODE,
  );
  try {
    const env = await dependencies.files.stage(dependencies.paths.envPath, envBytes, ENV_MODE);
    return [config, env];
  } catch (error) {
    await dependencies.files.discard(config);
    throw error;
  }
}

async function discardPair(
  dependencies: ModelConfigDependencies,
  staged: readonly StagedFile[],
): Promise<void> {
  await Promise.all(staged.map((file) => dependencies.files.discard(file)));
}

async function commitPair(
  dependencies: ModelConfigDependencies,
  staged: readonly [StagedFile, StagedFile],
): Promise<void> {
  await dependencies.files.commit(staged[0]);
  await dependencies.files.commit(staged[1]);
}

async function restorePrevious(
  dependencies: ModelConfigDependencies,
  configBytes: Buffer,
  envBytes: Buffer,
  reactivate: readonly HostService[] | null,
): Promise<void> {
  const rollback = await stagePair(dependencies, configBytes, envBytes);
  try {
    await commitPair(dependencies, rollback);
  } catch (error) {
    // Cleanup is best-effort here; the durable journal remains the source of recovery truth.
    await Promise.allSettled(rollback.map((file) => dependencies.files.discard(file)));
    throw error;
  }
  if (reactivate !== null) {
    await dependencies.restart(reactivate);
    await dependencies.health();
  }
}

function applyFailure(): ModelConfigError {
  return modelConfigError(
    "OSINARA_MODEL_CONFIG_APPLY_FAILED",
    "Новая конфигурация не была активирована; предыдущая конфигурация восстановлена",
  );
}

function ambiguousFailure(): ModelConfigError {
  return modelConfigError(
    "OSINARA_MODEL_CONFIG_STATE_AMBIGUOUS",
    "Не удалось подтвердить работоспособность после отката; состояние сервиса неоднозначно и требует проверки оператором",
  );
}

function bytesMatch(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && left.equals(right);
}

function pairMemberMatches(active: Buffer, previous: Buffer, candidate: Buffer): boolean {
  return bytesMatch(active, previous) || bytesMatch(active, candidate);
}

/** Takes the deploy controller's lock once per transaction; a running update refuses. */
type HoldUpdate = () => Promise<void>;

async function recoverPendingTransaction(
  dependencies: ModelConfigDependencies,
  holdUpdate: HoldUpdate,
  /**
   * False for the rollback of this process's own failed change: under both locks nothing could
   * have run its swapped files. True for a journal left by a crash: `osinara restart` may have.
   */
  swappedMayRun = true,
): Promise<void> {
  const journalBytes = await dependencies.files.readJournal();
  if (journalBytes === null) return;
  const journal = parseTransactionJournal(journalBytes);
  await holdUpdate();
  const [activeConfig, activeEnv] = await Promise.all([
    dependencies.files.read(dependencies.paths.configPath),
    dependencies.files.read(dependencies.paths.envPath),
  ]);

  // Unknown bytes imply an out-of-band write; overwriting them would destroy evidence.
  if (
    !pairMemberMatches(activeConfig, journal.previousConfig, journal.candidateConfig) ||
    !pairMemberMatches(activeEnv, journal.previousEnv, journal.candidateEnv)
  ) {
    throw ambiguousFailure();
  }

  // A swapped file may already run: `osinara restart` between a crash and this recovery recreates
  // services from it. Only a prepared journal with both files untouched needs no restart.
  const swapped =
    !bytesMatch(activeConfig, journal.previousConfig) ||
    !bytesMatch(activeEnv, journal.previousEnv);
  const activationMayHaveBegun = journal.phase !== "prepared" || (swappedMayRun && swapped);
  let recoveryJournal = journal;
  if (activationMayHaveBegun && journal.phase !== "rollback_started") {
    recoveryJournal = withJournalPhase(journal, "rollback_started");
    await dependencies.files.writeJournal(serializeTransactionJournal(recoveryJournal));
  }

  // The journal remains until both exact files and any required service activation are proven.
  try {
    await restorePrevious(
      dependencies,
      recoveryJournal.previousConfig,
      recoveryJournal.previousEnv,
      activationMayHaveBegun ? recoveryJournal.services : null,
    );
    await dependencies.files.removeJournal();
  } catch {
    throw ambiguousFailure();
  }
}

async function runUnderRecoveredLock<T>(
  dependencies: ModelConfigDependencies,
  operation: (holdUpdate: HoldUpdate) => Promise<T>,
): Promise<T> {
  const release = await dependencies.files.acquireLock();
  let releaseUpdate: (() => Promise<void>) | undefined;
  const holdUpdate: HoldUpdate = async () => {
    releaseUpdate ??= await dependencies.excludeUpdate();
  };
  let primaryFailure: unknown;
  try {
    await assertManagedState(dependencies);
    await recoverPendingTransaction(dependencies, holdUpdate);
    await assertManagedState(dependencies);
    return await operation(holdUpdate);
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    // Every lock is released even when an earlier release fails: a held lock blocks every later
    // command, and its holder keeps this process alive.
    let releaseFailure: unknown;
    for (const step of [releaseUpdate, release]) {
      if (step === undefined) continue;
      try {
        await step();
      } catch (releaseError) {
        releaseFailure ??= releaseError;
      }
    }
    // Lock cleanup is actionable only when no more important transaction failure exists.
    // oxlint-disable-next-line eslint/no-unsafe-finally -- only thrown when no primary failure would be replaced
    if (releaseFailure !== undefined && primaryFailure === undefined) throw releaseFailure;
  }
}

async function persistPhase(
  dependencies: ModelConfigDependencies,
  journal: ModelConfigTransactionJournal,
): Promise<void> {
  await dependencies.files.writeJournal(serializeTransactionJournal(journal));
}

export async function applyHostSettings(
  dependencies: ModelConfigDependencies,
  change: HostSettingsChange,
): Promise<{ readonly config: ModelProviderConfig; readonly files: HostSettingsFiles }> {
  await assertManagedState(dependencies);
  return runUnderRecoveredLock(dependencies, async (holdUpdate) => {
    await holdUpdate();
    const previousConfig = await dependencies.files.read(dependencies.paths.configPath);
    const previousEnv = await dependencies.files.read(dependencies.paths.envPath);
    const candidate = change.build({ config: previousConfig, env: previousEnv });
    const parsed = parseModelProviderConfigBytes(candidate.config);
    const staged = await stagePair(dependencies, candidate.config, candidate.env);

    try {
      await dependencies.preflight({
        configPath: staged[0].temporaryPath,
        envPath: staged[1].temporaryPath,
      });
    } catch {
      await discardPair(dependencies, staged);
      throw modelConfigError(
        "OSINARA_MODEL_CONFIG_PREFLIGHT_FAILED",
        "Предварительная проверка новой конфигурации не пройдена; активные файлы не изменены",
      );
    }

    const journal = createTransactionJournal(
      previousConfig,
      previousEnv,
      candidate.config,
      candidate.env,
      change.services,
    );
    try {
      // A durable prepared journal precedes the first rename, closing the split-pair crash window.
      await persistPhase(dependencies, journal);
      await commitPair(dependencies, staged);
      await persistPhase(dependencies, withJournalPhase(journal, "activation_started"));
      await dependencies.restart(change.services);
      await dependencies.health();
    } catch {
      let discardFailure: unknown;
      try {
        await discardPair(dependencies, staged);
      } catch (error) {
        discardFailure = error;
      }
      try {
        await recoverPendingTransaction(dependencies, holdUpdate, false);
      } catch {
        throw ambiguousFailure();
      }
      if (discardFailure !== undefined) {
        throw modelConfigError(
          "OSINARA_MODEL_CONFIG_CLEANUP_FAILED",
          "Предыдущая конфигурация восстановлена, но временные файлы не удалось удалить; требуется проверка оператором",
        );
      }
      throw applyFailure();
    }

    // A failed unlink/fsync can mean either durable journal state; never claim a definite outcome.
    try {
      await dependencies.files.removeJournal();
    } catch {
      throw ambiguousFailure();
    }
    return { config: parsed, files: candidate };
  });
}

export async function applyModelConfiguration(
  dependencies: ModelConfigDependencies,
  input: ApplyModelConfigurationInput,
): Promise<Pick<ModelSelection, "primaryModelId" | "provider">> {
  const applied = await applyHostSettings(dependencies, {
    build: ({ config, env }) => ({
      config:
        typeof input.configBytes === "function" ? input.configBytes(config) : input.configBytes,
      env: buildModelEnvironment(env, input),
    }),
    services: ["agent"],
  });
  return {
    primaryModelId: applied.config.agent.models.primary.id,
    provider: applied.config.provider,
  };
}

export async function getCurrentModelSelection(
  dependencies: ModelConfigDependencies,
): Promise<ModelSelection> {
  await assertManagedState(dependencies);
  return runUnderRecoveredLock(dependencies, async () => {
    const config = parseModelProviderConfigBytes(
      await dependencies.files.read(dependencies.paths.configPath),
    );
    return toModelSelection(config);
  });
}

export async function getModelConfigStatus(
  dependencies: ModelConfigDependencies,
): Promise<ModelConfigStatus> {
  await assertManagedState(dependencies);
  return runUnderRecoveredLock(dependencies, async () => {
    const [configBytes, envBytes] = await Promise.all([
      dependencies.files.read(dependencies.paths.configPath),
      dependencies.files.read(dependencies.paths.envPath),
    ]);
    return {
      ...readModelCredentialPresence(envBytes),
      selection: toModelSelection(parseModelProviderConfigBytes(configBytes)),
    };
  });
}

export async function readHostSettings(
  dependencies: ModelConfigDependencies,
): Promise<HostSettingsFiles> {
  await assertManagedState(dependencies);
  return runUnderRecoveredLock(dependencies, async () => {
    const [config, env] = await Promise.all([
      dependencies.files.read(dependencies.paths.configPath),
      dependencies.files.read(dependencies.paths.envPath),
    ]);
    return { config, env };
  });
}

export async function runExclusively<T>(
  dependencies: ModelConfigDependencies,
  operation: () => Promise<T>,
): Promise<T> {
  await assertManagedState(dependencies);
  return runUnderRecoveredLock(dependencies, async (holdUpdate) => {
    await holdUpdate();
    return await operation();
  });
}
