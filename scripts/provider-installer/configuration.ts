/**
 * Provider installer configuration primitives.
 *
 * Exports:
 * - `ADDRESS_MODE_OPTIONS`: the interactive address choice, without a default.
 * - `MODEL_PROVIDER`: the only chat model provider; the installer no longer asks for it.
 * - `confirmModelWithoutImages`: names a model blind to pictures and goes on only on yes.
 * - `requireCredential`: strict required secret validation.
 * - `generateInternalSecrets`: independent required internal credentials.
 * - `buildOwnerBootstrapOutput`: stable post-install owner deep-link contract.
 */
import type {
  NormalizedModel,
  AddressMode,
  InternalSecrets,
  ModelProvider,
  OwnerBootstrapOutput,
  PromptAdapter,
  PromptOption,
} from "./contracts.ts";
import { InstallerError } from "./errors.ts";

const INTERNAL_SECRET_MINIMUM_LENGTH = 32;
const BOOTSTRAP_CODE_PATTERN = /^[A-Za-z0-9_-]+$/u;
const TELEGRAM_USERNAME_PATTERN = /^[A-Za-z0-9_]{5,32}$/u;

export const ADDRESS_MODE_OPTIONS: readonly PromptOption<AddressMode>[] = [
  { label: "Автоматический адрес sslip.io", value: "sslip-io" },
  { label: "Собственный домен", value: "custom-domain" },
];

export const MODEL_PROVIDER: ModelProvider = "deepseek";

export function requireCredential(value: string, label: string): string {
  const credential = value.trim();
  if (!credential || /[\s'\0]/u.test(credential)) {
    throw new InstallerError(
      "OSINARA_INSTALL_CREDENTIAL_INVALID",
      `Обязательное значение «${label}» не задано или содержит пробельные символы`,
    );
  }
  return credential;
}

export function generateInternalSecrets(generate: (purpose: string) => string): InternalSecrets {
  const secrets: InternalSecrets = {
    agentInternalToken: generate("agent-internal-token"),
    appDatabasePassword: generate("app-database-password"),
    invitationSigningSecret: generate("invitation-signing-secret"),
    postgresPassword: generate("postgres-password"),
    telegramWebhookSecretToken: generate("telegram-webhook-secret-token"),
    workflowPostgresPassword: generate("workflow-postgres-password"),
  };
  const values = Object.values(secrets);
  if (
    values.some((value) => value.length < INTERNAL_SECRET_MINIMUM_LENGTH || /\s/u.test(value)) ||
    new Set(values).size !== values.length
  ) {
    throw new InstallerError(
      "OSINARA_INSTALL_SECRET_GENERATION_FAILED",
      "Не удалось создать независимые внутренние секреты требуемой длины",
    );
  }
  return secrets;
}

export function buildOwnerBootstrapOutput(input: {
  botUsername: string;
  code: string;
  expiresAt: string;
}): OwnerBootstrapOutput {
  const expiresAt = new Date(input.expiresAt);
  if (
    !TELEGRAM_USERNAME_PATTERN.test(input.botUsername) ||
    !BOOTSTRAP_CODE_PATTERN.test(input.code) ||
    Number.isNaN(expiresAt.getTime()) ||
    expiresAt.toISOString() !== input.expiresAt
  ) {
    throw new InstallerError(
      "OSINARA_INSTALL_BOOTSTRAP_OUTPUT_INVALID",
      "Executor вернул некорректные данные первичной привязки владельца",
    );
  }
  return {
    code: "OSINARA_OWNER_BOOTSTRAP_READY",
    expiresAt: input.expiresAt,
    url: `https://t.me/${input.botUsername}?start=${encodeURIComponent(input.code)}`,
  };
}

const WITHOUT_IMAGES_DECLINED = {
  OSINARA_CONFIG_MODEL_WITHOUT_IMAGES_DECLINED:
    "Конфигурация не изменена: выберите модель, которая видит картинки",
  OSINARA_INSTALL_MODEL_WITHOUT_IMAGES_DECLINED:
    "Установка остановлена до изменений на сервере: выберите модель, которая видит картинки",
} as const;

/** The catalog says the model cannot read pictures: the owner hears it before anything is written. */
export async function confirmModelWithoutImages(
  model: Pick<NormalizedModel, "displayName" | "supportsImageInput">,
  prompts: PromptAdapter,
  code: keyof typeof WITHOUT_IMAGES_DECLINED,
): Promise<void> {
  if (model.supportsImageInput) return;
  const agreed = await prompts.confirm(
    `${model.displayName} не видит картинки: фото из сообщений и картинки из файлов Мия видеть не будет. Продолжить с этой моделью?`,
  );
  if (!agreed) throw new InstallerError(code, WITHOUT_IMAGES_DECLINED[code]);
}
