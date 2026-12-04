/**
 * External Telegram group capability catalog.
 *
 * Exports:
 * - `EXTERNAL_GROUP_CAPABILITY_CATALOG`: persisted capabilities with model usage metadata.
 * - `SANDBOX_FILE_CAPABILITY_CATALOG`: same-name guarded Eve capabilities for group workspaces.
 * - Derived capability-name tuples used by validation and execution policy.
 * - `FRAMEWORK_TOOLS_DENIED_IN_EXTERNAL_GROUPS`: Eve built-ins overridden fail-closed externally.
 * - `ExternalGroupToolName`: validated persisted allowlist value.
 * - `requiresImageGenerationToolName`: marks capabilities that need a configured image provider.
 * - `requiresTelegramWidgetsToolName`: marks capabilities that exist only with widgets switched on.
 * - `parseExternalGroupToolAllowlist`: validates the complete persisted policy atomically.
 */
interface ExternalGroupCapability<Name extends string = string> {
  readonly name: Name;
  // Set when the capability only exists under one model provider, so the owner-facing grant surface
  // can drop it while persisted validation still recognizes a grant made under a previous provider.
  readonly requiresImageGeneration?: true;
  // Set when the capability exists only while Telegram widgets (Bot API beta) are switched on.
  readonly requiresTelegramWidgets?: true;
  readonly usage: string;
}

function capabilityNames<const Catalog extends readonly ExternalGroupCapability[]>(
  catalog: Catalog,
): { readonly [Index in keyof Catalog]: Catalog[Index]["name"] } {
  return catalog.map(({ name }) => name) as {
    readonly [Index in keyof Catalog]: Catalog[Index]["name"];
  };
}

// Persisted grants are action-level where one static descriptor contains distinct side effects.
export const EXTERNAL_GROUP_CAPABILITY_CATALOG = [
  {
    name: "generate_image",
    requiresImageGeneration: true,
    usage:
      "создавать изображения и редактировать доступные исходники, сохраняя результат новым файлом в workspace текущей группы; отправлять результат отдельным вызовом send_workspace_image",
  },
  {
    name: "fetch_telegram_avatars",
    requiresImageGeneration: true,
    usage:
      "скачивать аватарки участников текущей группы в её workspace как референсы для картинок про них: стиль по просьбе, без унижения и не выдавая картинку за настоящее фото",
  },
  {
    name: "import_telegram_attachment",
    usage:
      "принимать и импортировать UTF-8 файлы TXT, Markdown, JSON, CSV, TSV, HTML, XML и YAML из сообщений текущей группы",
  },
  {
    name: "inspect_workspace_image",
    usage: "видеть фото из сообщений и изображения workspace текущей группы",
  },
  { name: "list_memories", usage: "постранично читать память текущей группы" },
  { name: "list_memory_threads", usage: "постранично читать нити памяти текущей группы" },
  {
    name: "list_group_history",
    usage: "читать и фильтровать сохранённую историю текущей Telegram-группы",
  },
  {
    name: "manage_memory.delete",
    usage: "мягко удалить запись памяти текущей группы по безопасной ссылке memoryRef",
  },
  {
    name: "manage_memory.edit",
    usage: "изменить содержимое или классификацию записи памяти текущей группы по memoryRef",
  },
  {
    name: "manage_memory.undo",
    usage:
      "немедленно отменить только что выполненное сохранение памяти по возвращённому memoryRef",
  },
  {
    name: "manage_memory_conflict",
    usage: "по явному решению пользователя разрешить показанный конфликт памяти текущей группы",
  },
  {
    name: "manage_memory_thread.complete",
    usage: "явно завершить нить текущей группы по проверенному событию и source refs",
  },
  {
    name: "manage_memory_thread.reactivate",
    usage: "явно реактивировать завершённую нить текущей группы",
  },
  // A grant without a tool: the documents of the group's messages come into the model's request
  // (plan 2026-12-03, part 2).
  {
    name: "read_documents",
    usage: "читать документы PDF, Word и PowerPoint из сообщений текущей группы",
  },
  { name: "read_memory_thread", usage: "читать bounded source-backed историю нити текущей группы" },
  { name: "remember", usage: "сохранить одну запись в память текущей группы" },
  {
    name: "remove_group_file",
    usage: "после подтверждения безвозвратно удалить файл из workspace текущей группы",
  },
  {
    name: "search_memories",
    usage: "найти по словам и смыслу записи памяти текущей группы",
  },
  { name: "search_memory_threads", usage: "искать нити памяти текущей группы по смыслу" },
  {
    name: "send_workspace_file",
    usage: "отправить файл из workspace документом в текущий Telegram-чат или тему",
  },
  {
    name: "send_widget",
    requiresTelegramWidgets: true,
    usage: "отправлять виджет Telegram из HTML-файла группы, без ссылок",
  },
  {
    // generate_image implies this one: an image that can never be shown is not a capability.
    name: "send_workspace_image",
    usage: "показать картинку из workspace фотографией в текущем Telegram-чате или теме",
  },
  {
    name: "web_fetch",
    usage: "безопасно загрузить текст HTTP(S)-страницы через контролируемый сетевой шлюз",
  },
  {
    name: "web_search",
    usage:
      "искать в интернете провайдерским поиском модели; выполняется на стороне провайдера, отзыв права действует со следующего шага модели",
  },
] as const satisfies readonly ExternalGroupCapability[];

export const EXTERNAL_GROUP_TOOL_NAMES = capabilityNames(EXTERNAL_GROUP_CAPABILITY_CATALOG);
export type ExternalGroupToolName = (typeof EXTERNAL_GROUP_TOOL_NAMES)[number];

// Persisted validation stays provider-agnostic on purpose: a grant made while another provider was
// active must keep the surrounding policy parseable instead of invalidating every other capability.
const IMAGE_GENERATION_TOOL_NAMES: ReadonlySet<string> = new Set(
  (EXTERNAL_GROUP_CAPABILITY_CATALOG as readonly ExternalGroupCapability[])
    .filter(({ requiresImageGeneration }) => requiresImageGeneration === true)
    .map(({ name }) => name),
);

export function requiresImageGenerationToolName(value: string): boolean {
  return IMAGE_GENERATION_TOOL_NAMES.has(value);
}

const TELEGRAM_WIDGET_TOOL_NAMES: ReadonlySet<string> = new Set(
  (EXTERNAL_GROUP_CAPABILITY_CATALOG as readonly ExternalGroupCapability[])
    .filter(({ requiresTelegramWidgets }) => requiresTelegramWidgets === true)
    .map(({ name }) => name),
);

export function requiresTelegramWidgetsToolName(value: string): boolean {
  return TELEGRAM_WIDGET_TOOL_NAMES.has(value);
}

// Same-name wrappers preserve Eve's native contracts while adding live authorization and exact
// group-root confinement. They remain baseline capabilities and need no persisted grant.
export const SANDBOX_FILE_CAPABILITY_CATALOG = [
  { name: "glob", usage: "найти пути файлов в /workspace/group по glob-шаблону" },
  { name: "grep", usage: "найти текст внутри файлов в /workspace/group" },
  { name: "read_file", usage: "прочитать файл из /workspace/group" },
  { name: "write_file", usage: "создать или изменить файл в /workspace/group" },
] as const satisfies readonly ExternalGroupCapability[];

export const ALWAYS_AVAILABLE_SANDBOX_FILE_TOOL_NAMES = capabilityNames(
  SANDBOX_FILE_CAPABILITY_CATALOG,
);

// Application tools are emitted per mode, so an external group never sees a descriptor it cannot
// use. Eve 0.40.0 allows same-name overrides but not per-mode removal, so forbidden built-ins still
// receive explicit denial definitions while file built-ins receive guarded same-name wrappers.
// `web_fetch` is conditionally denied because a local controlled override is grantable.
// DeepSeek web_search uses a local executor with a live grant check. Other providers retain native
// search, whose descriptor is released only while the current step's policy carries the grant.
export const FRAMEWORK_TOOLS_DENIED_IN_EXTERNAL_GROUPS = [
  "agent",
  "ask_question",
  "bash",
  "todo",
  "web_fetch",
  "web_search",
] as const;

export function isExternalGroupToolName(value: string): value is ExternalGroupToolName {
  return (EXTERNAL_GROUP_TOOL_NAMES as readonly string[]).includes(value);
}

export function parseExternalGroupToolAllowlist(
  value: unknown,
): ReadonlySet<ExternalGroupToolName> | null {
  if (!Array.isArray(value)) return null;

  // One unknown or duplicate entry invalidates the complete trusted policy rather than granting a
  // known subset. Registration rejects both shapes, so seeing either means persisted corruption.
  const allowed = new Set<ExternalGroupToolName>();
  for (const name of value) {
    if (typeof name !== "string" || !isExternalGroupToolName(name) || allowed.has(name))
      return null;
    allowed.add(name);
  }
  return allowed;
}
