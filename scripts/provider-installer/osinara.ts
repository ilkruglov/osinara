#!/usr/bin/env node
/**
 * Osinara release CLI executable.
 *
 * Constructs:
 * - Invokes the stable command router.
 * - Wires install to immutable release, live provider, root host, TLS, webhook, and bootstrap adapters.
 * - Wires root/Linux operational, model-configuration and optional-feature commands for an
 *   installed host.
 */
import { randomBytes } from "node:crypto";
import { resolve4 } from "node:dns/promises";

import {
  applyHostSettings,
  applyModelConfiguration,
  readHostSettings,
} from "../model-config/controller.ts";
import { ROLLBACK_JOURNAL_PATH } from "../model-config/production.ts";
import { ModelConfigError } from "../model-config/errors.ts";
import { CLI_COMMANDS, runCli } from "./cli.ts";
import type { CliOperation } from "./cli.ts";
import { runInteractiveConfigCommand } from "./config-command.ts";
import { InstallerError } from "./errors.ts";
import { validateFalKey } from "./feature-credentials.ts";
import { runFeaturesCommand } from "./features-command.ts";
import { requireCommandVersion } from "./command-version.ts";
import { validateGroqVoiceCredential } from "./groq-validation.ts";
import { createHostInstallationExecutor } from "./host-executor.ts";
import { generateIntegrationTokenEncryptionKey } from "./host-features.ts";
import { runInteractiveInstaller } from "./installer.ts";
import { createPublicIpv4Sources, createTelegramGetMe } from "./network-adapters.ts";
import { createOperationalCommands, requireNoArguments } from "./operational-commands.ts";
import { createProductionHostOperations } from "./production-host-operations.ts";
import { createInstalledModelConfigDependencies } from "./production-model-config.ts";
import {
  assertOperationalHost,
  createProductionOperationalCommands,
} from "./production-operational-commands.ts";
import { createProviderAdapters } from "./provider-adapters.ts";
import { createReleaseAssetsResolver } from "./release-assets.ts";
import {
  rollbackStateOnDisk,
  runDeployController,
  runRollbackCommand,
} from "./rollback-command.ts";
import { createTerminalPrompts } from "./terminal-prompts.ts";
import { isAppError } from "../../agent/lib/app-error.js";
import type { FalImageModelId } from "../../agent/lib/image-generation/fal-image-models.js";
import { telegramWebhookIpAddress } from "../../agent/lib/telegram-webhook/webhook-target.js";

const PROVIDER_CATALOG_TIMEOUT_MS = 10_000;
const PROVIDER_SMOKE_TIMEOUT_MS = 30_000;
const RELEASE_DOWNLOAD_TIMEOUT_MS = 120_000;
const FAL_KEY_CHECK_TIMEOUT_MS = 15_000;
declare const OSINARA_INSTALL_ARCHIVE_SHA256: string;
declare const OSINARA_INSTALL_RELEASE_VERSION: string;

const checkFalKey = (key: string, model: FalImageModelId): Promise<void> =>
  validateFalKey({ fetch: globalThis.fetch, key, model, timeoutMs: FAL_KEY_CHECK_TIMEOUT_MS });

const install: CliOperation = async (args) => {
  if (args.length !== 0) {
    throw new InstallerError(
      "OSINARA_CLI_ARGUMENT_INVALID",
      "Команда install не принимает аргументы",
    );
  }
  // Optional and explicit: our installers never fix the webhook IP unless this setting asks for it.
  let webhookIpAddress: string | null;
  try {
    webhookIpAddress = telegramWebhookIpAddress(process.env.TELEGRAM_WEBHOOK_IP_ADDRESS);
  } catch (error) {
    throw new InstallerError(
      "OSINARA_INSTALL_TELEGRAM_WEBHOOK_INPUT_INVALID",
      isAppError(error) ? error.message : "TELEGRAM_WEBHOOK_IP_ADDRESS задан некорректно",
    );
  }
  const prompts = createTerminalPrompts();
  const providerAdapters = createProviderAdapters({
    catalogTimeoutMs: PROVIDER_CATALOG_TIMEOUT_MS,
    fetch: globalThis.fetch,
    smokeTimeoutMs: PROVIDER_SMOKE_TIMEOUT_MS,
  });
  const hostOperations = createProductionHostOperations();
  await hostOperations.assertHostPrerequisites();
  const executeInstallation = createHostInstallationExecutor(hostOperations);
  try {
    return await runInteractiveInstaller({
      executeInstallation,
      generateEncryptionKey: generateIntegrationTokenEncryptionKey,
      generateSecret: () => randomBytes(32).toString("base64url"),
      getTelegramMe: createTelegramGetMe(),
      listModels: providerAdapters.listModels,
      now: () => new Date(),
      prompts,
      publicIpv4Sources: createPublicIpv4Sources(),
      telegramWebhookIpAddress: webhookIpAddress,
      resolveIpv4: (hostname) => resolve4(hostname),
      resolveReleaseAssets: createReleaseAssetsResolver({
        archiveSha256: OSINARA_INSTALL_ARCHIVE_SHA256,
        fetch: globalThis.fetch,
        timeoutMs: RELEASE_DOWNLOAD_TIMEOUT_MS,
        version: OSINARA_INSTALL_RELEASE_VERSION,
      }),
      validateGroq: (apiKey) =>
        validateGroqVoiceCredential({
          apiKey,
          fetch: globalThis.fetch,
          timeoutMs: PROVIDER_CATALOG_TIMEOUT_MS,
        }),
      validateModel: providerAdapters.validateModel,
      validateFalKey: checkFalKey,
    });
  } finally {
    prompts.close();
  }
};

const config: CliOperation = async (args) => {
  if (args.length !== 0) {
    throw new InstallerError(
      "OSINARA_CLI_ARGUMENT_INVALID",
      "Команда config не принимает аргументы",
    );
  }
  const prompts = createTerminalPrompts();
  const providerAdapters = createProviderAdapters({
    catalogTimeoutMs: PROVIDER_CATALOG_TIMEOUT_MS,
    fetch: globalThis.fetch,
    smokeTimeoutMs: PROVIDER_SMOKE_TIMEOUT_MS,
  });
  try {
    return await runInteractiveConfigCommand({
      apply: async (input) => {
        try {
          return await applyModelConfiguration(createInstalledModelConfigDependencies(), input);
        } catch (error) {
          if (error instanceof ModelConfigError) {
            throw new InstallerError(error.code, error.message.slice(error.code.length + 2));
          }
          throw error;
        }
      },
      listModels: providerAdapters.listModels,
      prompts,
      validateGroq: (apiKey) =>
        validateGroqVoiceCredential({
          apiKey,
          fetch: globalThis.fetch,
          timeoutMs: PROVIDER_CATALOG_TIMEOUT_MS,
        }),
      validateModel: providerAdapters.validateModel,
    });
  } finally {
    prompts.close();
  }
};

const features: CliOperation = async (args) => {
  requireNoArguments("features", args);
  const prompts = createTerminalPrompts();
  const dependencies = createInstalledModelConfigDependencies();
  try {
    return await runFeaturesCommand({
      apply: (change) => applyHostSettings(dependencies, change),
      prompts,
      readActive: () => readHostSettings(dependencies),
      validateFalKey: checkFalKey,
    });
  } finally {
    prompts.close();
  }
};

const operationalCommands = createOperationalCommands(
  // Read when doctor runs: the build defines the constant, a run from source has none.
  createProductionOperationalCommands({
    // `typeof` of an undeclared constant is "undefined": a run from source has no build defines.
    commandVersion: () =>
      requireCommandVersion(
        typeof OSINARA_INSTALL_RELEASE_VERSION === "string"
          ? OSINARA_INSTALL_RELEASE_VERSION
          : undefined,
      ),
  }),
);
const rollback: CliOperation = async (args) => {
  requireNoArguments("rollback", args);
  assertOperationalHost({
    gid: process.getgid?.(),
    platform: process.platform,
    uid: process.getuid?.(),
  });
  const prompts = createTerminalPrompts();
  try {
    return await runRollbackCommand({
      prompts,
      rollbackState: (backup) =>
        rollbackStateOnDisk(backup, {
          backups: "/opt/osinara/backups",
          journal: ROLLBACK_JOURNAL_PATH,
        }),
      runController: runDeployController,
    });
  } finally {
    prompts.close();
  }
};

const operations = Object.fromEntries(
  CLI_COMMANDS.map((command) => {
    if (command === "install") return [command, install];
    if (command === "config") return [command, config];
    if (command === "features") return [command, features];
    if (command === "rollback") return [command, rollback];
    return [command, operationalCommands[command]];
  }),
);

/** Keeps the source entrypoint compatible with both native ESM and the CommonJS SEA bundle. */
async function main(): Promise<void> {
  // No command reports success until its immutable release/host adapter is wired and verified.
  process.exitCode = await runCli(process.argv.slice(2), {
    operations,
    writeError: (message) => process.stderr.write(`${message}\n`),
    writeOutput: (message) => process.stdout.write(`${message}\n`),
  });
}

void main();
