/**
 * Authored skill contract: limits, reserved names and the deterministic publication rubric.
 *
 * Exports:
 * - `AUTHORED_SKILL_LIMITS`, `AUTHORED_SKILL_REQUIRED_SECTIONS`, `EVE_BUILTIN_TOOL_NAMES`.
 * - `AuthoredSkillDraft`: the exact payload a publish carries.
 * - `assertAuthoredSkillDraft`: throws a coded AppError listing every rubric problem at once.
 * - `isReservedSkillName`, `stepToolNames`: helpers shared with tests and the tool description.
 * - `externalGroupMissingTools`: step tools an external group's allowlist does not cover.
 * - `SKILL_SECRET_PROBLEM`: why a text with a key is refused, here and in `skill-input-secrets.ts`,
 *   which checks the rest of the `manage_skill` input (examples, trials, protocols).
 *
 * Key constructs:
 * - The rubric checks structure only: sections exist, tool names in the steps are real, referenced
 *   files were supplied, no untrusted-context blocks and no secrets were pasted in. Whether the
 *   steps reach the goal is the owner's call after the trial run, never the backend's.
 * - A snake_case token in backticks inside «Шаги» is treated as a tool name; single words such as
 *   `action` or `scope` are parameters and stay unchecked.
 */
import { AppError } from "../app-error.js";
import { KNOWLEDGE_SKILL_NAMES } from "../group-skills/knowledge-skills.js";
import { containsSecret } from "../secret-redaction.js";
import { ALWAYS_AVAILABLE_SANDBOX_FILE_TOOL_NAMES } from "../tool-policy/group-tool-catalog.js";
import { externalImageSearchGranted } from "../tool-policy/image-search-availability.js";

export const AUTHORED_SKILL_LIMITS = Object.freeze({
  activeSkillsPerFamily: 40,
  changeNoteMaxCharacters: 500,
  descriptionMaxCharacters: 400,
  fileMaxCharacters: 6_000,
  filesMax: 4,
  /** Every granted skill costs one line of the external prompt and one package per turn. */
  grantsPerGroup: 10,
  markdownMaxCharacters: 8_000,
  trialSummaryMaxCharacters: 1_000,
});

export const AUTHORED_SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,39}$/u;
const AUTHORED_SKILL_FILE_PATTERN = /^references\/[a-z0-9][a-z0-9-]{0,39}\.md$/u;

export const AUTHORED_SKILL_REQUIRED_SECTIONS = Object.freeze([
  "## Когда применять",
  "## Шаги",
  "## Проверка результата",
]);

/** Framework tools a skill may name besides the application catalog of its mode. */
export const EVE_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "agent",
  "ask_question",
  "bash",
  "glob",
  "grep",
  "load_skill",
  "read_file",
  "todo",
  "web_fetch",
  "web_search",
  "write_file",
]);

// Every built-in package name: an authored skill of the same name would override it in trusted
// chats and lose to it in external groups, i.e. mean two things under one name. The knowledge
// skills come from their catalog so a new analyst is reserved without touching this list.
const RESERVED_NAMES: ReadonlySet<string> = new Set([
  "agent-browser",
  "authored",
  "behavior-preferences",
  "docx",
  "health-journal",
  "imagegen",
  "pdf",
  "skill-authoring",
  "telegram-widgets",
  "xlsx",
  ...KNOWLEDGE_SKILL_NAMES,
]);
const RESERVED_PREFIXES = ["authored-", "gws-"] as const;

const UNTRUSTED_BLOCK_PATTERN =
  /<\/?(?:untrusted[a-z_]*|retrieved_long_term_memory|existing_memory|preceding_context|memory_review_source_selection)\b/iu;
const REFERENCE_MENTION_PATTERN = /references\/[a-z0-9][a-z0-9-]{0,39}\.md/gu;
const STEP_TOOL_PATTERN = /`([a-z]+(?:_[a-z0-9]+)+|agent|bash|glob|grep|todo)`/gu;

export interface AuthoredSkillDraft {
  readonly changeNote: string;
  readonly description: string;
  readonly files: Readonly<Record<string, string>>;
  readonly markdown: string;
  readonly name: string;
  readonly trialSummary: string;
}

export function isReservedSkillName(name: string): boolean {
  return RESERVED_NAMES.has(name) || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function sectionBody(markdown: string, heading: string): string | null {
  const start = markdown.indexOf(`\n${heading}`);
  const from = start === -1 ? (markdown.startsWith(heading) ? 0 : -1) : start + 1;
  if (from === -1) return null;
  const rest = markdown.slice(from + heading.length);
  const next = rest.search(/\n## /u);
  return next === -1 ? rest : rest.slice(0, next);
}

/**
 * What every interactive external turn gets without a grant: the application core
 * (`buildModeToolSurface`) and `load_skill`, whose wrapper checks the skill's own grant when it runs.
 */
const EXTERNAL_GROUP_CORE_TOOL_NAMES = [
  "load_skill",
  "manage_behavior_preference",
  "read_profile_view",
] as const;

export interface ExternalGroupSurfaceOptions {
  /** `IMAGE_GENERATION_AVAILABLE`: a stored drawing grant surfaces nothing without a provider. */
  imageGenerationAvailable: boolean;
}

/**
 * Tool names an interactive external turn really gets, as `buildModeToolSurface` builds them:
 * the application core, action-level memory grants as `manage_memory` / `manage_memory_thread`,
 * and a drawing grant with `send_workspace_image` only while a provider is configured. The action
 * itself is still checked when the tool runs.
 */
function externalGroupSurfaceToolNames(
  allowed: ReadonlySet<string>,
  options: ExternalGroupSurfaceOptions,
): Set<string> {
  const names = new Set<string>([...allowed, ...EXTERNAL_GROUP_CORE_TOOL_NAMES]);
  if ([...allowed].some((name) => name.startsWith("manage_memory."))) names.add("manage_memory");
  if ([...allowed].some((name) => name.startsWith("manage_memory_thread.")))
    names.add("manage_memory_thread");
  if (allowed.has("generate_image")) {
    if (options.imageGenerationAvailable) names.add("send_workspace_image");
    else names.delete("generate_image");
  }
  if (externalImageSearchGranted(allowed, false)) names.add("search_image");
  return names;
}

/** Step tools an external group cannot call: everything outside its surface and the baseline file tools. */
export function externalGroupMissingTools(
  markdown: string,
  allowed: ReadonlySet<string>,
  options: ExternalGroupSurfaceOptions,
): string[] {
  const surface = externalGroupSurfaceToolNames(allowed, options);
  return stepToolNames(markdown).filter(
    (name) =>
      !surface.has(name) &&
      !(ALWAYS_AVAILABLE_SANDBOX_FILE_TOOL_NAMES as readonly string[]).includes(name),
  );
}

/** Tool names the «Шаги» section refers to, in order of first mention. */
export function stepToolNames(markdown: string): string[] {
  const steps = sectionBody(markdown, "## Шаги");
  if (steps === null) return [];
  const names: string[] = [];
  for (const match of steps.matchAll(STEP_TOOL_PATTERN)) {
    const name = match[1]!;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

function sizeProblems(draft: AuthoredSkillDraft): string[] {
  const limits = AUTHORED_SKILL_LIMITS;
  const problems: string[] = [];
  if (draft.description.trim().length === 0) problems.push("description пустое");
  if (draft.description.length > limits.descriptionMaxCharacters) {
    problems.push(`description длиннее ${limits.descriptionMaxCharacters} символов`);
  }
  if (draft.markdown.trim().length === 0) problems.push("markdown пустой");
  if (draft.markdown.length > limits.markdownMaxCharacters) {
    problems.push(`markdown длиннее ${limits.markdownMaxCharacters} символов`);
  }
  const fileEntries = Object.entries(draft.files);
  if (fileEntries.length > limits.filesMax) problems.push(`файлов больше ${limits.filesMax}`);
  for (const [path, content] of fileEntries) {
    if (!AUTHORED_SKILL_FILE_PATTERN.test(path)) {
      problems.push(`путь файла ${path} не вида references/<имя>.md`);
    }
    if (content.trim().length === 0) problems.push(`файл ${path} пустой`);
    if (content.length > limits.fileMaxCharacters) {
      problems.push(`файл ${path} длиннее ${limits.fileMaxCharacters} символов`);
    }
  }
  if (draft.changeNote.length > limits.changeNoteMaxCharacters) {
    problems.push(`changeNote длиннее ${limits.changeNoteMaxCharacters} символов`);
  }
  if (draft.trialSummary.length > limits.trialSummaryMaxCharacters) {
    problems.push(`trialSummary длиннее ${limits.trialSummaryMaxCharacters} символов`);
  }
  return problems;
}

export const SKILL_SECRET_PROBLEM =
  "в тексте есть строка, похожая на ключ, токен или пароль; навык не хранит секреты";

function rubricProblems(draft: AuthoredSkillDraft, knownToolNames: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  if (/^---\s*\n/u.test(draft.markdown)) {
    problems.push("markdown начинается с frontmatter; description передаётся отдельным полем");
  }
  for (const heading of AUTHORED_SKILL_REQUIRED_SECTIONS) {
    if (sectionBody(draft.markdown, heading) === null) problems.push(`нет раздела «${heading}»`);
  }
  const unknown = stepToolNames(draft.markdown).filter(
    (name) => !knownToolNames.has(name) && !EVE_BUILTIN_TOOL_NAMES.has(name),
  );
  if (unknown.length > 0) {
    problems.push(`в шагах названы инструменты, которых нет в этом режиме: ${unknown.join(", ")}`);
  }
  // An image skill without a prompt template makes the model compose an image prompt from scratch
  // on every run; the template belongs in a reference file.
  if (
    stepToolNames(draft.markdown).includes("generate_image") &&
    Object.keys(draft.files).length === 0
  ) {
    problems.push(
      "навык с generate_image должен нести references/<имя>.md с английским шаблоном промпта",
    );
  }
  const mentioned = new Set(draft.markdown.match(REFERENCE_MENTION_PATTERN) ?? []);
  for (const path of mentioned) {
    if (!(path in draft.files)) problems.push(`markdown ссылается на ${path}, а файл не передан`);
  }
  const texts = [draft.markdown, ...Object.values(draft.files)];
  if (texts.some((text) => UNTRUSTED_BLOCK_PATTERN.test(text))) {
    problems.push("в тексте есть служебный блок недоверенного контекста; перескажи своими словами");
  }
  // The description reaches external groups' context, the change note and the trial summary stay
  // in the version history: none of them may carry a key either.
  const stored = [...texts, draft.description, draft.changeNote, draft.trialSummary];
  if (stored.some(containsSecret)) problems.push(SKILL_SECRET_PROBLEM);
  return problems;
}

const SKILL_MAX_LINES = 150;

/**
 * Advisory checklist: a skill that fails these still publishes, but the owner and the author see
 * why it may load or run worse than it could.
 */
function rubricWarnings(draft: AuthoredSkillDraft): string[] {
  const warnings: string[] = [];
  if (sectionBody(draft.markdown, "## Когда не применять") === null) {
    warnings.push("нет раздела «Когда не применять»: без границ навык будут загружать не по делу");
  }
  const steps = sectionBody(draft.markdown, "## Шаги") ?? "";
  const stepLines = steps.split("\n").filter((line) => /^\s*(?:\d+[.)]|[-*])\s+/u.test(line));
  if (stepLines.length < 2)
    warnings.push("в «Шагах» меньше двух пунктов: навык не описывает порядок действий");
  if (!/[,;]|\bили\b/iu.test(draft.description)) {
    warnings.push(
      "description без косвенных формулировок: перечисли через запятую, по каким ещё просьбам навык нужен",
    );
  }
  if (draft.markdown.split("\n").length > SKILL_MAX_LINES) {
    warnings.push(`markdown длиннее ${SKILL_MAX_LINES} строк: объёмное вынеси в references/`);
  }
  return warnings;
}

export interface AuthoredSkillRubricReport {
  /** Concrete trust or structure failures; a draft with any of them is refused. */
  blocking: string[];
  /** Quality hints; the draft still publishes, the owner sees them in the result. */
  warnings: string[];
}

/** The explicit checklist: blocking items refuse, warnings only inform. */
export function rubricChecklist(
  draft: AuthoredSkillDraft,
  knownToolNames: ReadonlySet<string>,
): AuthoredSkillRubricReport {
  return { blocking: rubricProblems(draft, knownToolNames), warnings: rubricWarnings(draft) };
}

/**
 * Validates a publish payload. Name and size problems are terminal for the payload; rubric
 * problems are retryable because the model can fix the text and call again. Returns the advisory
 * warnings of a draft that passed.
 */
export function assertAuthoredSkillDraft(
  draft: AuthoredSkillDraft,
  options: { knownToolNames: ReadonlySet<string> },
): string[] {
  if (!AUTHORED_SKILL_NAME_PATTERN.test(draft.name)) {
    throw new AppError(
      "AGENT_SKILL_NAME_INVALID",
      "Имя навыка: 2–40 символов, строчные латинские буквы, цифры и дефис, начинается с буквы или цифры",
    );
  }
  if (isReservedSkillName(draft.name)) {
    throw new AppError("AGENT_SKILL_NAME_RESERVED", `Имя ${draft.name} занято встроенным навыком`);
  }
  if (draft.trialSummary.trim().length === 0) {
    throw new AppError(
      "AGENT_SKILL_TRIAL_MISSING",
      "Перед публикацией выполни навык на одном реальном примере и опиши результат в trialSummary",
    );
  }
  if (draft.changeNote.trim().length === 0) {
    throw new AppError(
      "AGENT_SKILL_CHANGE_NOTE_MISSING",
      "Опиши в changeNote, что изменилось и зачем",
    );
  }
  const sizes = sizeProblems(draft);
  if (sizes.length > 0) {
    throw new AppError(
      "AGENT_SKILL_CONTENT_TOO_LARGE",
      `Навык не проходит по размеру: ${sizes.join("; ")}`,
    );
  }
  const rubric = rubricChecklist(draft, options.knownToolNames);
  if (rubric.blocking.length > 0) {
    throw new AppError(
      "AGENT_SKILL_RUBRIC_FAILED",
      `Навык не проходит рубрику: ${rubric.blocking.join("; ")}`,
    );
  }
  return rubric.warnings;
}

/** Rubric for stored content re-read against the current tool catalog (rollback). */
export function assertStoredSkillContent(
  content: {
    description: string;
    files: Readonly<Record<string, string>>;
    markdown: string;
    name: string;
  },
  knownToolNames: ReadonlySet<string>,
): string[] {
  const rubric = rubricChecklist(
    { ...content, changeNote: "-", trialSummary: "-" },
    knownToolNames,
  );
  if (rubric.blocking.length > 0) {
    throw new AppError(
      "AGENT_SKILL_RUBRIC_FAILED",
      `Эта версия больше не проходит рубрику в текущем режиме: ${rubric.blocking.join("; ")}`,
    );
  }
  return rubric.warnings;
}
