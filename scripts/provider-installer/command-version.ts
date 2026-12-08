/**
 * The `osinara` command's own version.
 *
 * Exports:
 * - `requireCommandVersion`: the release the build defined (`OSINARA_INSTALL_RELEASE_VERSION`), or a
 *   named error for a run from source, where the constant does not exist.
 */
import { InstallerError } from "./errors.ts";

export function requireCommandVersion(defined: string | undefined): string {
  if (defined === undefined) {
    throw new InstallerError(
      "OSINARA_CLI_BUILD_REQUIRED",
      "У запуска из исходников нет версии команды, а doctor сверяет её с установленной Мией; соберите команду",
    );
  }
  return defined;
}
