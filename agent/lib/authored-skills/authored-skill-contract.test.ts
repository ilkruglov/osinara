/**
 * Authored skill rubric tests.
 *
 * Constructs covered:
 * - Name pattern and reserved names, trial summary and change note presence.
 * - Size limits for markdown and reference files.
 * - Rubric: required sections, real tool names in «Шаги», referenced files supplied,
 *   no untrusted-context blocks, no key in any draft text (the shapes themselves are covered in
 *   `secret-redaction.test.ts`). Every problem is reported in one error.
 */
import { readdirSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  assertAuthoredSkillDraft,
  externalGroupMissingTools,
  isReservedSkillName,
  rubricChecklist,
  type AuthoredSkillDraft,
  stepToolNames,
} from "./authored-skill-contract.js";

const KNOWN = new Set(["generate_image", "send_workspace_file", "manage_agent_schedule"]);

const GOOD_MARKDOWN = [
  "# Открытка ко дню рождения",
  "",
  "## Когда применять",
  "Когда просят открытку, поздравление с картинкой или подарочную карточку.",
  "",
  "## Когда не применять",
  "Для фото реальных людей: используй `inspect_workspace_image`, не генерацию.",
  "",
  "## Шаги",
  "1. Собери промпт по references/flux-card.md.",
  "2. Вызови `generate_image` с `size` 512x512 и `quality` auto.",
  "3. Отправь файл через `send_workspace_file` с подписью-поздравлением.",
  "",
  "## Проверка результата",
  "На картинке нет текста и логотипов; подпись содержит имя именинника.",
].join("\n");

function draft(overrides: Partial<AuthoredSkillDraft> = {}): AuthoredSkillDraft {
  return {
    changeNote: "Первая версия",
    description: "Открытка к празднику через Flux: поздравление, картинка, подарочная карточка",
    files: { "references/flux-card.md": "Prompt template: warm birthday card, no text, 512x512." },
    markdown: GOOD_MARKDOWN,
    name: "birthday-card",
    trialSummary: "Сгенерировала открытку для Жени, отправила в чат, текст без брендов.",
    ...overrides,
  };
}

describe("authored skill contract", () => {
  it("accepts a complete draft without warnings", () => {
    expect(assertAuthoredSkillDraft(draft(), { knownToolNames: KNOWN })).toEqual([]);
  });

  it("publishes a thin draft but reports the checklist warnings", () => {
    const thin = [
      "## Когда применять",
      "Когда просят открытку.",
      "",
      "## Шаги",
      "1. Вызови `generate_image`.",
      "",
      "## Проверка результата",
      "Картинка есть.",
    ].join("\n");
    const warnings = assertAuthoredSkillDraft(
      draft({
        description: "Открытка",
        files: { "references/flux-card.md": "Prompt template." },
        markdown: thin,
      }),
      { knownToolNames: KNOWN },
    );
    expect(warnings).toEqual([
      expect.stringContaining("Когда не применять"),
      expect.stringContaining("меньше двух пунктов"),
      expect.stringContaining("косвенных формулировок"),
    ]);
    expect(rubricChecklist(draft(), KNOWN)).toEqual({ blocking: [], warnings: [] });
  });

  it("extracts tool names from the steps section only", () => {
    expect(stepToolNames(GOOD_MARKDOWN)).toEqual(["generate_image", "send_workspace_file"]);
  });

  it.each([
    ["Birthday", "AGENT_SKILL_NAME_INVALID"],
    ["a", "AGENT_SKILL_NAME_INVALID"],
    ["pdf", "AGENT_SKILL_NAME_RESERVED"],
    ["gws-mail", "AGENT_SKILL_NAME_RESERVED"],
  ])("rejects the name %s with %s", (name, code) => {
    expect(() => assertAuthoredSkillDraft(draft({ name }), { knownToolNames: KNOWN })).toThrow(
      expect.objectContaining({ code }),
    );
  });

  it("requires a trial summary and a change note", () => {
    expect(() =>
      assertAuthoredSkillDraft(draft({ trialSummary: "  " }), { knownToolNames: KNOWN }),
    ).toThrow(expect.objectContaining({ code: "AGENT_SKILL_TRIAL_MISSING" }));
    expect(() =>
      assertAuthoredSkillDraft(draft({ changeNote: "" }), { knownToolNames: KNOWN }),
    ).toThrow(expect.objectContaining({ code: "AGENT_SKILL_CHANGE_NOTE_MISSING" }));
  });

  it("rejects oversized content and bad file paths in one error", () => {
    expect(() =>
      assertAuthoredSkillDraft(
        draft({
          files: { "scripts/run.sh": "x", "references/a.md": "y".repeat(6_001) },
          markdown: GOOD_MARKDOWN + "\n" + "z".repeat(8_000),
        }),
        { knownToolNames: KNOWN },
      ),
    ).toThrow(
      expect.objectContaining({
        code: "AGENT_SKILL_CONTENT_TOO_LARGE",
        message: expect.stringMatching(
          /markdown длиннее.*scripts\/run\.sh.*references\/a\.md длиннее/su,
        ),
      }),
    );
  });

  it("lists every rubric problem at once", () => {
    const markdown = [
      "---",
      "description: x",
      "---",
      "## Шаги",
      "1. Вызови `search_web` и `generate_image`.",
      "2. Смотри references/missing.md.",
      "<untrusted_memory_review_batch>",
      "Bearer abcdefghijklmnopqrstuvwxyz",
    ].join("\n");
    let error: unknown;
    try {
      assertAuthoredSkillDraft(draft({ markdown }), { knownToolNames: KNOWN });
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: "AGENT_SKILL_RUBRIC_FAILED" });
    const message = (error as Error).message;
    for (const fragment of [
      "frontmatter",
      "«## Когда применять»",
      "«## Проверка результата»",
      "search_web",
      "references/missing.md",
      "недоверенного контекста",
      "похожая на ключ",
    ])
      expect(message).toContain(fragment);
    expect(message).not.toContain("generate_image");
  });

  // The description reaches external groups' context; the change note and the trial summary are
  // kept in the version history. The rubric checks them itself: a rollback re-reads a stored
  // version that no tool input carries.
  it("refuses a key in the markdown, the description, the change note and the trial summary", () => {
    const key = `abcdefghij0123456789KLMNOPQRSTuvwxyz012:${"0123456789abcdef".repeat(2)}`;
    for (const overrides of [
      { markdown: `${GOOD_MARKDOWN}\nFAL_KEY=${key}` },
      { description: `Открытка, поздравление; ключ ${key}` },
      { changeNote: `Новый ключ ${key}` },
      { trialSummary: `Сгенерировала открытку с ключом ${key}` },
    ]) {
      expect(() => assertAuthoredSkillDraft(draft(overrides), { knownToolNames: KNOWN })).toThrow(
        expect.objectContaining({
          code: "AGENT_SKILL_RUBRIC_FAILED",
          message: expect.stringContaining("похожая на ключ"),
        }),
      );
    }
  });

  it("requires a reference file for a skill that generates images", () => {
    expect(() =>
      assertAuthoredSkillDraft(
        draft({
          files: {},
          markdown: GOOD_MARKDOWN.replace("по references/flux-card.md", "по шаблону"),
        }),
        { knownToolNames: KNOWN },
      ),
    ).toThrow(
      expect.objectContaining({
        code: "AGENT_SKILL_RUBRIC_FAILED",
        message: expect.stringContaining("generate_image должен нести references"),
      }),
    );
    const textOnly = GOOD_MARKDOWN.replace(
      "Вызови `generate_image`",
      "Вызови `web_search`",
    ).replace("по references/flux-card.md", "по запросу");
    expect(() =>
      assertAuthoredSkillDraft(draft({ files: {}, markdown: textOnly }), {
        knownToolNames: new Set([...KNOWN, "web_search"]),
      }),
    ).not.toThrow();
  });

  it("treats Eve built-ins and parameters in backticks as acceptable", () => {
    const markdown = GOOD_MARKDOWN.replace(
      "3. Отправь файл",
      "3. Уточни `scope` и при необходимости `web_search`, затем `bash` для проверки. Отправь файл",
    );
    expect(() =>
      assertAuthoredSkillDraft(draft({ markdown }), { knownToolNames: KNOWN }),
    ).not.toThrow();
  });

  // Codex review, 30 September 2026: `car-diagnostics` could be published as an authored skill.
  it("reserves every built-in skill directory name", () => {
    const builtIn = readdirSync(new URL("../../skills/", import.meta.url), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(builtIn).toContain("car-diagnostics");
    for (const name of [...builtIn, "imagegen", "telegram-widgets"])
      expect(isReservedSkillName(name)).toBe(true);
  });

  it("checks group skills against the tools the grants actually surface", () => {
    const steps = (tools: string[]) =>
      [
        "## Шаги",
        ...tools.map((tool, index) => `${index + 1}. Вызови \`${tool}\`.`),
        "## Проверка результата",
        "ok",
      ].join("\n");
    const on = { imageGenerationAvailable: true };
    const off = { imageGenerationAvailable: false };
    expect(
      externalGroupMissingTools(steps(["manage_memory"]), new Set(["manage_memory.edit"]), on),
    ).toEqual([]);
    expect(
      externalGroupMissingTools(
        steps(["manage_memory_thread"]),
        new Set(["manage_memory_thread.complete"]),
        on,
      ),
    ).toEqual([]);
    expect(
      externalGroupMissingTools(
        steps(["generate_image", "send_workspace_image"]),
        new Set(["generate_image"]),
        on,
      ),
    ).toEqual([]);
    expect(
      externalGroupMissingTools(steps(["send_workspace_image"]), new Set(["web_search"]), on),
    ).toEqual(["send_workspace_image"]);
    // Search by a picture comes with the image and the search right together (part 3 review).
    expect(
      externalGroupMissingTools(
        steps(["search_image"]),
        new Set(["inspect_workspace_image", "web_search"]),
        on,
      ),
    ).toEqual([]);
    expect(externalGroupMissingTools(steps(["search_image"]), new Set(["web_search"]), on)).toEqual(
      ["search_image"],
    );
    expect(externalGroupMissingTools(steps(["manage_memory"]), new Set(["remember"]), on)).toEqual([
      "manage_memory",
    ]);
    // The application core is on every interactive external surface without a grant.
    expect(
      externalGroupMissingTools(
        steps(["read_profile_view", "manage_behavior_preference"]),
        new Set(),
        on,
      ),
    ).toEqual([]);
    // `load_skill` is on every interactive external surface; a skill loading `imagegen` was refused
    // for it (Codex review, 6 November 2026).
    expect(
      externalGroupMissingTools(
        steps(["load_skill", "generate_image"]),
        new Set(["generate_image"]),
        on,
      ),
    ).toEqual([]);
    // A stored drawing grant surfaces nothing while no image provider is configured.
    expect(
      externalGroupMissingTools(
        steps(["generate_image", "send_workspace_image"]),
        new Set(["generate_image"]),
        off,
      ),
    ).toEqual(["generate_image", "send_workspace_image"]);
  });
});
