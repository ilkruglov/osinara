/**
 * `osinara doctor`: the installation checks and the command's version against the release.
 *
 * Exports:
 * - `DoctorSteps`: the installed release's version, the command's own, its layout, and the
 *   installation checks.
 * - `runDoctor`: runs the checks whatever the versions and reports a mismatch.
 *
 * Key constructs:
 * - The command parses the installation with its own strict schemas: a command older than the
 *   release may fail on a field it does not know. The release version is read from the manifest
 *   alone, before the checks, so a failed check names the mismatch first and the person learns the
 *   real cause; a passing check with a mismatch is a warning, not a failure (review of plan
 *   2026-12-06-installer-and-commands).
 */
import { ModelConfigError } from "../model-config/errors.ts";
import { InstallerError, isInstallerError } from "./errors.ts";

export interface DoctorSteps<T extends object> {
  readonly checkInstallation: () => Promise<T>;
  readonly commandUpdatesItself: () => Promise<boolean>;
  readonly commandVersion: string;
  readonly readReleaseVersion: () => Promise<string>;
}

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function mismatch(commandVersion: string, version: string, updatesItself: boolean): string | null {
  const order = compareVersions(commandVersion, version);
  if (order === 0) return null;
  if (order > 0) {
    return `Команда osinara версии ${commandVersion} новее установленной Мии ${version}: обновление Мии ещё не установлено, не встало или откачено командой osinara rollback`;
  }
  return `Команда osinara версии ${commandVersion} старше установленной Мии ${version}: ${
    updatesItself
      ? "последнее обновление не заменило её, причина в журнале контроллера (DEPLOY_CLI_UPDATE_FAILED или DEPLOY_CLI_UPDATE_INTERRUPTED)"
      : "эта установка не обновляет команду сама, и её проверки могут не понимать новую установку"
  }`;
}

export async function runDoctor<T extends object>(steps: DoctorSteps<T>) {
  const version = await steps.readReleaseVersion();
  const updatesItself = await steps.commandUpdatesItself();
  const warning = mismatch(steps.commandVersion, version, updatesItself);
  let checked: T;
  try {
    checked = await steps.checkInstallation();
  } catch (error) {
    if (warning === null) throw error;
    // Both carry a stable code and a message written for the person; anything else is not quoted.
    const cause =
      isInstallerError(error) || error instanceof ModelConfigError
        ? error.message
        : "непредвиденная ошибка";
    throw new InstallerError(
      "OSINARA_DOCTOR_COMMAND_VERSION_MISMATCH",
      `${warning}. Проверка установки не прошла: ${cause}`,
      { cause: error },
    );
  }
  return {
    ...checked,
    code: warning === null ? ("OSINARA_DOCTOR_OK" as const) : ("OSINARA_DOCTOR_WARNING" as const),
    commandUpdatesItself: updatesItself,
    commandVersion: steps.commandVersion,
    version,
    ...(warning === null ? {} : { warning }),
  };
}
