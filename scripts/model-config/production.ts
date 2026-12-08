/**
 * Production wiring for the root-owned model configuration controller.
 *
 * Exports:
 * - `PRODUCTION_MODEL_CONFIG_PATHS`: canonical host paths, journal, and lock location.
 * - `DEPLOY_CONTROLLER_LOCK_PATH`: the deploy controller's lock (`LOCK_FILE` in
 *   `scripts/production-deploy/common.sh`), held while host settings change.
 * - `createProductionModelConfigDependencies`: binds host files to injected service operations.
 */
import type { ModelConfigDependencies, ModelConfigPaths } from "./contracts.js";
import { modelConfigError } from "./errors.js";
import { holdKernelLock } from "./kernel-lock.js";
import { RootModelConfigFileStore } from "./root-file-store.js";

export const PRODUCTION_MODEL_CONFIG_PATHS: ModelConfigPaths = Object.freeze({
  configPath: "/opt/osinara/agent-model-providers.json",
  envPath: "/opt/osinara/.env",
  journalPath: "/opt/osinara/.model-config.transaction",
  lockPath: "/opt/osinara/.model-config.lock",
});

export const DEPLOY_CONTROLLER_LOCK_PATH = "/run/lock/osinara-production-deploy.lock";
const UPDATE_LOCK_WAIT_SECONDS = 30;

export function createProductionModelConfigDependencies(
  operations: Pick<ModelConfigDependencies, "health" | "preflight" | "restart">,
  /** The deploy controller's lock; tests point it at their own file and wait less. */
  updateLock: { readonly path: string; readonly waitSeconds: number } = {
    path: DEPLOY_CONTROLLER_LOCK_PATH,
    waitSeconds: UPDATE_LOCK_WAIT_SECONDS,
  },
): ModelConfigDependencies {
  return {
    assertRoot: () => {
      if (process.getuid?.() !== 0 || process.getgid?.() !== 0) {
        throw modelConfigError(
          "OSINARA_MODEL_CONFIG_ROOT_REQUIRED",
          "Изменение конфигурации модели разрешено только пользователю root",
        );
      }
    },
    excludeUpdate: () =>
      holdKernelLock({
        busy: () =>
          modelConfigError(
            "OSINARA_SETTINGS_UPDATE_RUNNING",
            "Сейчас устанавливается обновление Мии; повторите команду, когда оно закончится",
          ),
        target: updateLock.path,
        // The controller holds its lock for seconds every minute to poll; a real update holds it
        // for minutes.
        waitSeconds: updateLock.waitSeconds,
      }),
    files: new RootModelConfigFileStore(PRODUCTION_MODEL_CONFIG_PATHS),
    health: operations.health,
    paths: PRODUCTION_MODEL_CONFIG_PATHS,
    preflight: operations.preflight,
    restart: operations.restart,
  };
}
