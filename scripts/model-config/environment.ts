/**
 * Byte-preserving `.env` edits.
 *
 * Exports:
 * - `setEnvironmentAssignments`: replaces, removes, or appends exact assignments and preserves every
 *   unrelated byte and line ending.
 * - `readEnvironmentAssignments`: reads the values of named variables (quoted or bare).
 * - `buildModelEnvironment`: the model and Groq credentials as such an edit.
 * - `readModelCredentialPresence`: reports target assignment presence without exposing values.
 *
 * Key constructs:
 * - Values are written single-quoted, as the installer writes them: Compose and systemd's
 *   `EnvironmentFile` both read them literally, so a value may hold no whitespace, quote,
 *   backslash (Compose reads a backslash before the closing quote as an escape) or NUL.
 * - Only the installer's own lines are accepted: a comment, a blank line, `NAME='value'` or
 *   `NAME=value` with a plain bare value. Any other line (Compose's colon form, inline comments,
 *   `${VAR}`, other quotes, `export`, a byte order mark) is refused with its line number: two review
 *   rounds found such lines read one way here and another by Compose, once replacing the Google
 *   encryption key (owner's decision, plan 2026-12-06-installer-and-commands).
 */
import { modelConfigError } from "./errors.js";

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const NUL = 0x00;
const COMMENT_OR_BLANK = /^[\t ]*(?:#.*)?$/su;
// A bare value is printable ASCII without quotes, `#`, `$` or a backslash: the installer writes
// nothing else bare, and Compose trims Unicode spaces (a no-break space from a web page) that a
// wider class would keep. Lines are matched as latin1, so every class here is ASCII.
const ASSIGNMENT =
  /^([A-Za-z_][A-Za-z0-9_]*)=(?:'([^'\\\r\n]*)'|([\x21\x25\x26\x28-\x5b\x5d-\x7e]*))$/su;

interface EnvironmentLine {
  readonly content: Buffer;
  readonly ending: Buffer;
}

function splitLines(source: Buffer): EnvironmentLine[] {
  const lines: EnvironmentLine[] = [];
  let start = 0;
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] !== LINE_FEED) continue;
    const contentEnd = index > start && source[index - 1] === CARRIAGE_RETURN ? index - 1 : index;
    lines.push({
      content: source.subarray(start, contentEnd),
      ending: source.subarray(contentEnd, index + 1),
    });
    start = index + 1;
  }
  if (start < source.length)
    lines.push({ content: source.subarray(start), ending: Buffer.alloc(0) });
  return lines;
}

function unsupportedLine(index: number): never {
  throw modelConfigError(
    "OSINARA_MODEL_CONFIG_ENV_UNSUPPORTED",
    `В .env на строке ${String(index + 1)} запись не в формате установщика (ИМЯ='значение'); команда такой файл не правит. Приведите строку к этому виду и повторите`,
  );
}

/** The variable a line assigns, null for a comment or a blank line; any other line is refused. */
function assignmentName(line: EnvironmentLine, index: number): string | null {
  const text = line.content.toString("latin1");
  if (COMMENT_OR_BLANK.test(text)) return null;
  return text.match(ASSIGNMENT)?.[1] ?? unsupportedLine(index);
}

/** Line indexes of each named variable; a name assigned twice cannot be edited safely. */
function indexesOf(lines: EnvironmentLine[], names: readonly string[]): Map<string, number> {
  const wanted = new Set(names);
  const found = new Map<string, number>();
  const duplicated = new Set<string>();
  lines.forEach((line, index) => {
    const name = assignmentName(line, index);
    if (name === null || !wanted.has(name)) return;
    if (found.has(name)) duplicated.add(name);
    found.set(name, index);
  });
  if (duplicated.size > 0) {
    throw modelConfigError(
      "OSINARA_MODEL_CONFIG_ENV_DUPLICATE",
      `В .env обнаружены повторяющиеся ${[...duplicated].sort().join(", ")}; удалите дубликаты и повторите операцию`,
    );
  }
  return found;
}

function quotedValue(value: string, name: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  if (!bytes.length || /[\s'\\]/u.test(value) || bytes.includes(NUL)) {
    throw modelConfigError(
      "OSINARA_MODEL_CONFIG_CREDENTIAL_INVALID",
      `Обязательное значение ${name} пусто или содержит пробелы, кавычку, обратную косую черту либо нулевой символ`,
    );
  }
  return Buffer.concat([Buffer.from("'"), bytes, Buffer.from("'")]);
}

function preferredEnding(lines: EnvironmentLine[]): Buffer {
  return lines.find((line) => line.ending.length > 0)?.ending ?? Buffer.from("\n");
}

/** `null` removes the assignment; a string replaces it in place or appends it at the end. */
export function setEnvironmentAssignments(
  source: Buffer,
  assignments: Readonly<Record<string, string | null>>,
): Buffer {
  const names = Object.keys(assignments);
  const rendered = new Map<string, Buffer>();
  for (const name of names) {
    const value = assignments[name];
    if (value !== null && value !== undefined) {
      rendered.set(name, Buffer.concat([Buffer.from(`${name}=`), quotedValue(value, name)]));
    }
  }
  const lines = splitLines(source);
  const indexes = indexesOf(lines, names);
  const byIndex = new Map([...indexes].map(([name, index]) => [index, name]));
  const ending = preferredEnding(lines);
  const output: Buffer[] = [];

  // Existing target lines retain their original line ending; a removed one leaves no blank line.
  lines.forEach((line, index) => {
    const name = byIndex.get(index);
    if (name === undefined) {
      output.push(line.content, line.ending);
      return;
    }
    const replacement = rendered.get(name);
    if (replacement) output.push(replacement, line.ending);
  });

  // Missing assignments are appended without rewriting or decoding any unrelated source bytes.
  const appended = [...rendered].filter(([name]) => !indexes.has(name));
  if (appended.length > 0 && output.length > 0 && !output.at(-1)?.equals(ending)) {
    output.push(ending);
  }
  for (const [, line] of appended) output.push(line, ending);
  return Buffer.concat(output);
}

/** Values of the named variables present in the file; absent names are left out. */
export function readEnvironmentAssignments(
  source: Buffer,
  names: readonly string[],
): Record<string, string> {
  const lines = splitLines(source);
  const values: Record<string, string> = {};
  for (const [name, index] of indexesOf(lines, names)) {
    const match = lines[index]?.content.toString("utf8").match(ASSIGNMENT);
    values[name] = match?.[2] ?? match?.[3] ?? "";
  }
  return values;
}

export function buildModelEnvironment(
  source: Buffer,
  input: {
    readonly groqApiKey?: string;
    readonly modelApiKey: string;
  },
): Buffer {
  // An omitted Groq credential removes stale access.
  return setEnvironmentAssignments(source, {
    MODEL_API_KEY: input.modelApiKey,
    GROQ_API_KEY: input.groqApiKey ?? null,
  });
}

export function readModelCredentialPresence(source: Buffer): {
  readonly groqApiKeyConfigured: boolean;
  readonly modelApiKeyConfigured: boolean;
} {
  const indexes = indexesOf(splitLines(source), ["MODEL_API_KEY", "GROQ_API_KEY"]);
  return {
    groqApiKeyConfigured: indexes.has("GROQ_API_KEY"),
    modelApiKeyConfigured: indexes.has("MODEL_API_KEY"),
  };
}
