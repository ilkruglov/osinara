/**
 * Osinara CLI command router.
 *
 * Exports:
 * - `CLI_COMMANDS`: stable command surface.
 * - `runCli`: routes commands to injected adapters and maps failures to process exit codes.
 * - `unavailableOperation`: explicit fail-closed adapter for release wiring not yet shipped.
 */
import { ModelConfigError } from "../model-config/errors.ts";
import { InstallerError, isInstallerError } from "./errors.ts";

export const CLI_COMMANDS = [
  "install",
  "status",
  "config",
  "features",
  "doctor",
  "logs",
  "restart",
  "rollback",
  "owner-bootstrap",
] as const;

export type CliCommand = (typeof CLI_COMMANDS)[number];
export type CliOperation = (args: readonly string[]) => Promise<unknown>;

export interface CliDependencies {
  operations: Partial<Record<CliCommand, CliOperation>>;
  writeError: (message: string) => void;
  writeOutput: (message: string) => void;
}

const HELP = [
  "Мия: установка и обслуживание (все команды от root)",
  "Использование:",
  "  osinara install          первичная установка на чистый сервер",
  "  osinara status           версия, адрес, модель и здоровье сайта",
  "  osinara doctor           права файлов, конфиги Compose, здоровье, версии команды и релиза",
  "  osinara logs [N]         последние N строк логов каждого сервиса, от 1 до 200, по умолчанию 100",
  "  osinara restart          пересоздать контейнеры и проверить здоровье",
  "  osinara rollback         вернуть сервер к копии перед последним обновлением",
  "  osinara config           модель, глубина рассуждения, ключи DeepSeek и Groq",
  "  osinara features         картинки, Google, Browserless, виджеты, карточки собеседников",
  "  osinara owner-bootstrap  новая ссылка владельца, пока владельца нет",
].join("\n");

function isCliCommand(value: string): value is CliCommand {
  return (CLI_COMMANDS as readonly string[]).includes(value);
}

export function unavailableOperation(command: CliCommand): CliOperation {
  return async () => {
    throw new InstallerError(
      "OSINARA_CLI_OPERATION_UNAVAILABLE",
      `Операция «${command}» недоступна: обязательный release adapter еще не подключен`,
    );
  };
}

export async function runCli(
  argv: readonly string[],
  dependencies: CliDependencies,
): Promise<number> {
  const command = argv[0];
  if (!command || command === "help" || command === "--help" || command === "-h") {
    dependencies.writeOutput(HELP);
    return 0;
  }
  if (!isCliCommand(command)) {
    dependencies.writeError(
      `OSINARA_CLI_COMMAND_INVALID: Неизвестная команда «${command}». Запустите osinara --help`,
    );
    return 2;
  }

  const operation = dependencies.operations[command] ?? unavailableOperation(command);
  try {
    const result = await operation(argv.slice(1));
    dependencies.writeOutput(JSON.stringify(result));
    return 0;
  } catch (error) {
    // Both carry a stable code and a message written for the person, never a secret.
    if (isInstallerError(error) || error instanceof ModelConfigError) {
      dependencies.writeError(error.message);
      return 1;
    }
    // Anything else may quote a path, a command line or a key: only the fact is said.
    dependencies.writeError(
      "OSINARA_CLI_UNEXPECTED_ERROR: Операция завершилась непредвиденной ошибкой; подробности не выводятся, чтобы не показать секреты. Проверьте osinara doctor",
    );
    return 1;
  }
}
