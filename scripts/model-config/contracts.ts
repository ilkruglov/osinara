/**
 * Atomic model configuration controller contracts.
 *
 * Exports:
 * - `ModelConfigPaths`: dependency-injected managed, journal, and lock paths.
 * - `StagedFile` and `ModelConfigFileStore`: durable same-directory file transaction boundary.
 * - `ModelConfigDependencies`: privilege, update exclusion, preflight, activation, and health.
 * - `HostService`, `HostSettingsFiles`, `HostSettingsChange`: one change of the model config and
 *   `.env`, built from the active files, with the Compose services that activate it.
 * - `ApplyModelConfigurationInput`: config bytes (or a function of the active ones) and credentials.
 * - `ModelSelection` and `ModelConfigStatus`: secret-free CLI response contracts.
 */
export interface ModelConfigPaths {
  readonly configPath: string;
  readonly envPath: string;
  readonly journalPath: string;
  readonly lockPath: string;
}

export interface StagedFile {
  readonly destinationPath: string;
  readonly temporaryPath: string;
}

export interface ModelConfigFileStore {
  acquireLock(): Promise<() => Promise<void>>;
  /** A root-owned regular file with one of the allowed modes. */
  assertManagedFile(path: string, modes: readonly number[]): Promise<void>;
  commit(staged: StagedFile): Promise<void>;
  discard(staged: StagedFile): Promise<void>;
  read(path: string): Promise<Buffer>;
  readJournal(): Promise<Buffer | null>;
  removeJournal(): Promise<void>;
  stage(destinationPath: string, bytes: Buffer, mode: number): Promise<StagedFile>;
  writeJournal(bytes: Buffer): Promise<void>;
}

export interface ModelConfigCandidatePaths {
  readonly configPath: string;
  readonly envPath: string;
}

/** Compose services a settings change recreates: the agent, and the sandbox pair for Browserless. */
export type HostService = "agent" | "sandbox-egress-proxy" | "sandbox-runner";

export interface HostSettingsFiles {
  readonly config: Buffer;
  readonly env: Buffer;
}

export interface HostSettingsChange {
  /** Builds the candidate files from the active ones, under the controller's lock. */
  readonly build: (active: HostSettingsFiles) => HostSettingsFiles;
  /** Recreated to activate the change, and again to activate the previous files on rollback. */
  readonly services: readonly HostService[];
}

export interface ModelConfigDependencies {
  readonly assertRoot: () => Promise<void> | void;
  /**
   * Holds the deploy controller's lock for the rest of the transaction, or refuses while an update
   * runs: an update stops and replaces the same services.
   */
  readonly excludeUpdate: () => Promise<() => Promise<void>>;
  readonly files: ModelConfigFileStore;
  readonly health: () => Promise<void>;
  readonly paths: ModelConfigPaths;
  readonly preflight: (candidatePaths: ModelConfigCandidatePaths) => Promise<void>;
  readonly restart: (services: readonly HostService[]) => Promise<void>;
}

export interface ApplyModelConfigurationInput {
  /** Exact bytes, or a function of the active config bytes evaluated under the lock. */
  readonly configBytes: Buffer | ((activeConfig: Buffer) => Buffer);
  readonly groqApiKey?: string;
  readonly modelApiKey: string;
}

export interface ModelSelection {
  readonly primaryModelId: string;
  readonly provider: string;
  readonly visionEnabled: boolean;
  readonly voiceEnabled: boolean;
}

export interface ModelConfigStatus {
  readonly groqApiKeyConfigured: boolean;
  readonly modelApiKeyConfigured: boolean;
  readonly selection: ModelSelection;
}
