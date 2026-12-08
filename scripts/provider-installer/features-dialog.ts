/**
 * The optional features dialog of the installer and of `osinara features`.
 *
 * Exports:
 * - `FeatureDialogDependencies`: prompts, the fal key check, the public address and the scope.
 * - `askFeatureChanges`: one question per feature with its state; returns only what changed.
 *
 * Key constructs:
 * - Each question names the current state, so the dialog is also the status of the features.
 * - Every credential is checked before it is returned: a refused or unchecked key stops the
 *   dialog, and nothing is written (fail-fast, no fallback to "save it anyway").
 * - The installer asks only about images, Google and Browserless; widgets and person cards keep
 *   their Compose defaults until the owner changes them with `osinara features`.
 */
import {
  isFalImageModelId,
  type FalImageModelId,
} from "../../agent/lib/image-generation/fal-image-models.js";
import { googleOAuthRedirectUri } from "../../agent/lib/google-workspace/google-workspace-config.js";
import type { PromptAdapter, PromptOption } from "./contracts.js";
import { InstallerError } from "./errors.js";
import { requireBrowserlessKey, requireGoogleClient } from "./feature-credentials.js";
import type { HostFeatureChange, HostFeatureState } from "./host-features.js";

type Choice = "disable" | "enable" | "keep";

export interface FeatureDialogDependencies {
  readonly prompts: PromptAdapter;
  /** `https://<address>` the Google return address is built from; null when `.env` lacks it. */
  readonly publicBaseUrl: string | null;
  readonly scope: "all" | "installer";
  readonly validateFalKey: (key: string, model: FalImageModelId) => Promise<void>;
}

const FAL_MODEL_OPTIONS: readonly PromptOption<FalImageModelId>[] = [
  { label: "GPT Image 2.6 Flare: быстрее, точнее с надписями", value: "gpt-image-2.6-flare" },
  { label: "Seedream 5.5", value: "seedream-5.5" },
];

/** The prompt answers with one of the offered values; anything else is a broken prompt, not a yes. */
async function choose(
  prompts: PromptAdapter,
  question: string,
  offered: readonly PromptOption<Choice>[],
): Promise<Choice> {
  const choice: unknown = await prompts.select(question, offered);
  const picked = offered.find(({ value }) => value === choice);
  if (picked === undefined) {
    throw new InstallerError(
      "OSINARA_FEATURE_CHOICE_INVALID",
      "Получен ответ вне предложенных вариантов; ничего не изменено",
    );
  }
  return picked.value;
}

function options(enabled: boolean, changeLabel?: string): readonly PromptOption<Choice>[] {
  if (!enabled) {
    return [
      { label: "Оставить как есть", value: "keep" },
      { label: "Включить", value: "enable" },
    ];
  }
  return [
    { label: "Оставить как есть", value: "keep" },
    ...(changeLabel ? [{ label: changeLabel, value: "enable" as const }] : []),
    { label: "Выключить", value: "disable" },
  ];
}

async function askImages(
  state: HostFeatureState["images"],
  dependencies: FeatureDialogDependencies,
): Promise<HostFeatureChange["images"]> {
  const now = !state.enabled
    ? "выключены"
    : state.model === null
      ? "в .env настройки, которые агент не принимает (неизвестная модель или негодный ключ)"
      : `включены, модель ${state.model}`;
  const choice = await choose(
    dependencies.prompts,
    `Картинки (fal.ai): ${now}`,
    options(state.enabled, "Сменить ключ или модель"),
  );
  if (choice === "keep" && state.enabled && state.model === null) {
    // The agent refuses to start with an unknown model; keeping it would only roll back.
    throw new InstallerError(
      "OSINARA_FEATURE_FAL_MODEL_UNKNOWN",
      "Настройки картинок в /opt/osinara/.env агент не принимает: выберите «Сменить ключ или модель» или «Выключить»",
    );
  }
  if (choice === "keep") return undefined;
  if (choice === "disable") return null;
  const key = (await dependencies.prompts.secret("Введите ключ fal.ai")).trim();
  const model = await dependencies.prompts.select("Выберите модель картинок", FAL_MODEL_OPTIONS);
  if (!isFalImageModelId(model)) {
    throw new InstallerError(
      "OSINARA_FEATURE_FAL_MODEL_INVALID",
      "Выбрана неизвестная модель fal.ai",
    );
  }
  await dependencies.validateFalKey(key, model);
  return { key, model };
}

const GOOGLE_KEY_NOTE: Readonly<Record<HostFeatureState["googleKey"], string>> = {
  invalid: ", но ключ шифрования INTEGRATION_TOKEN_ENCRYPTION_KEY негодный",
  missing: ", ключ шифрования будет создан",
  ok: "",
};

async function askGoogle(
  state: Pick<HostFeatureState, "google" | "googleKey">,
  dependencies: FeatureDialogDependencies,
): Promise<HostFeatureChange["google"]> {
  // The agent's own check builds the address; an unusable base is never echoed (it may carry a
  // password) and only blocks switching Google on.
  let returnAddress: string | null = null;
  try {
    returnAddress =
      dependencies.publicBaseUrl === null
        ? null
        : googleOAuthRedirectUri(dependencies.publicBaseUrl);
  } catch {
    returnAddress = null;
  }
  const now = state.google ? `включён${GOOGLE_KEY_NOTE[state.googleKey]}` : "выключен";
  const client =
    returnAddress === null
      ? "нужен годный адрес Мии (PUBLIC_BASE_URL) в .env: его нет или агент его не принимает, поэтому включить Google сейчас нельзя"
      : `нужен OAuth-клиент Google типа «Web application» с адресом возврата ${returnAddress}; пока приложение Google в режиме Testing, вход живёт 7 дней`;
  const choice = await choose(
    dependencies.prompts,
    `Google Workspace: ${now}. Для подключения ${client}`,
    options(state.google, "Сменить OAuth-клиент"),
  );
  if (choice === "keep") return undefined;
  if (choice === "disable") return null;
  if (returnAddress === null) {
    throw new InstallerError(
      "OSINARA_FEATURE_PUBLIC_ADDRESS_INVALID",
      "Адрес Мии (PUBLIC_BASE_URL) в /opt/osinara/.env негодный или отсутствует, а по нему строится адрес возврата Google; проверьте установку через osinara doctor",
    );
  }
  const clientId = await dependencies.prompts.text("Введите client ID OAuth-клиента Google");
  const clientSecret = await dependencies.prompts.secret(
    "Введите client secret (его проверит первое подключение Google)",
  );
  return requireGoogleClient(clientId, clientSecret);
}

async function askBrowserless(
  enabled: boolean,
  dependencies: FeatureDialogDependencies,
): Promise<HostFeatureChange["browserless"]> {
  const choice = await choose(
    dependencies.prompts,
    `Browserless (чтение страниц за капчей): ${enabled ? "включён" : "выключен"}. Смена перезапустит контейнеры песочницы: идущие в них задачи прервутся`,
    options(enabled, "Сменить ключ"),
  );
  if (choice === "keep") return undefined;
  if (choice === "disable") return null;
  return requireBrowserlessKey(
    await dependencies.prompts.secret(
      "Введите ключ Browserless (ключ не проверяется заранее: ошибка будет видна при первом чтении страницы)",
    ),
  );
}

async function askSwitch(
  question: string,
  enabled: boolean,
  prompts: PromptAdapter,
): Promise<boolean | undefined> {
  const choice = await choose(
    prompts,
    `${question}: ${enabled ? "включены" : "выключены"}`,
    options(enabled),
  );
  if (choice === "keep") return undefined;
  return choice === "enable";
}

export async function askFeatureChanges(
  state: HostFeatureState,
  dependencies: FeatureDialogDependencies,
): Promise<HostFeatureChange> {
  const images = await askImages(state.images, dependencies);
  const google = await askGoogle(state, dependencies);
  const browserless = await askBrowserless(state.browserless, dependencies);
  const widgets =
    dependencies.scope === "all"
      ? await askSwitch("Виджеты Telegram", state.widgets, dependencies.prompts)
      : undefined;
  const personCards =
    dependencies.scope === "all"
      ? await askSwitch("Карточки собеседников", state.personCards, dependencies.prompts)
      : undefined;
  return {
    ...(browserless === undefined ? {} : { browserless }),
    ...(google === undefined ? {} : { google }),
    ...(images === undefined ? {} : { images }),
    ...(personCards === undefined ? {} : { personCards }),
    ...(widgets === undefined ? {} : { widgets }),
  };
}
