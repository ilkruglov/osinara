/**
 * Generated external-group capability instructions.
 *
 * Export:
 * - `externalGroupCapabilityInstructions`: renders the exact effective model capability surface.
 * - `ExternalGroupCapabilityInstructionOptions`: independently issued core capability switches.
 */
import {
  EXTERNAL_GROUP_CAPABILITY_CATALOG,
  SANDBOX_FILE_CAPABILITY_CATALOG,
  type ExternalGroupToolName,
} from "./group-tool-catalog.js";
import { IMAGE_GENERATION_AVAILABLE } from "../image-generation/image-generation-availability.js";
import {
  KNOWLEDGE_SKILL_CAPABILITY,
  KNOWLEDGE_SKILL_NAMES,
} from "../group-skills/knowledge-skills.js";
import { externalImageSearchGranted } from "./image-search-availability.js";

function modelInvocation(name: string): string {
  const memoryAction = /^manage_memory\.(edit|delete|undo)$/u.exec(name)?.[1];
  if (memoryAction) return `\`manage_memory\` с \`action=${memoryAction}\``;
  const threadAction = /^manage_memory_thread\.(complete|reactivate)$/u.exec(name)?.[1];
  return threadAction ? `\`manage_memory_thread\` с \`action=${threadAction}\`` : `\`${name}\``;
}

export interface ExternalGroupCapabilityInstructionOptions {
  /** Authored skills the owner granted to this group whose steps its allowlist covers. */
  authoredSkills?: readonly { description: string; name: string }[];
  includeApplicationCore: boolean;
  scheduledHistory: boolean;
  scheduledRun: boolean;
}

const DEFAULT_INSTRUCTION_OPTIONS: ExternalGroupCapabilityInstructionOptions = {
  includeApplicationCore: false,
  scheduledHistory: false,
  scheduledRun: false,
};

export function externalGroupCapabilityInstructions(
  allowed: ReadonlySet<ExternalGroupToolName>,
  options: ExternalGroupCapabilityInstructionOptions = DEFAULT_INSTRUCTION_OPTIONS,
): string {
  // Catalog order makes the prompt deterministic while the set keeps authorization exact.
  const effectiveCapabilities = [
    ...SANDBOX_FILE_CAPABILITY_CATALOG,
    ...EXTERNAL_GROUP_CAPABILITY_CATALOG.filter(
      ({ name }) =>
        allowed.has(name) &&
        !(
          (name === "generate_image" || name === "fetch_telegram_avatars") &&
          (options.scheduledRun || !IMAGE_GENERATION_AVAILABLE)
        ) &&
        !(name === "fetch_telegram_avatars" && !allowed.has("generate_image")),
    ),
  ];
  const applicationCore = options.includeApplicationCore
    ? [
        {
          name: "read_profile_view",
          usage: "прочитать выданный текущему чату снимок профиля по profileViewRef",
        },
        ...(options.scheduledRun
          ? []
          : [
              {
                name: "manage_behavior_preference",
                usage: "прочитать или изменить стиль ответов текущего чата по явной просьбе",
              },
            ]),
        ...(options.scheduledHistory
          ? [
              {
                name: "read_scheduled_group_history",
                usage: "последовательно прочитать разрешённый snapshot истории scheduled run",
              },
            ]
          : []),
      ]
    : [];
  // Not a grant of its own: it comes with the image and the search right together.
  const derived = externalImageSearchGranted(allowed, options.scheduledRun)
    ? [
        {
          name: "search_image",
          usage:
            "найти картинку группы в интернете по самой картинке: кто или что на ней и откуда она",
        },
      ]
    : [];
  const completeSurface = [...effectiveCapabilities, ...derived, ...applicationCore];
  const usage = completeSurface
    .map(({ name, usage: description }) => `- ${modelInvocation(name)}: ${description}.`)
    .join("\n");
  const effectiveAllowlist = completeSurface.map(({ name }) => modelInvocation(name)).join(", ");
  const effectiveSkills = [
    ...(IMAGE_GENERATION_AVAILABLE && !options.scheduledRun && allowed.has("generate_image")
      ? ["imagegen"]
      : []),
    // Analyst skills ride on the research grant: without `web_search` they would only guess.
    ...(!options.scheduledRun && allowed.has(KNOWLEDGE_SKILL_CAPABILITY)
      ? [...KNOWLEDGE_SKILL_NAMES]
      : []),
    // Granted authored skills were filtered against the allowlist by the resolver's source.
    ...(!options.scheduledRun ? (options.authoredSkills ?? []).map((skill) => skill.name) : []),
  ];
  const skillPurpose: Readonly<Record<string, string>> = {
    "auto-analyst": "аналитик по машинам и автопрому",
    "car-diagnostics":
      "диагностика неисправностей BMW E60 530i (N52B30) и Subaru BRZ / Toyota GT86 первого поколения",
    "policy-finance-analyst": "аналитик по политике и финансам",
    ...Object.fromEntries(
      (options.authoredSkills ?? []).map((skill) => [skill.name, skill.description]),
    ),
  };
  const skillUsage = [...effectiveSkills]
    .map(
      (name) =>
        `- \`load_skill\` с \`skill=${name}\`: ${skillPurpose[name] ?? `загрузить инструкции разрешённого skill \`${name}\``}.`,
    )
    .join("\n");
  const effectiveSkillNames = [...effectiveSkills].map((name) => `\`${name}\``).join(", ");
  // Naming an action-level tool that was never granted would reintroduce the capability the
  // surrounding prompt deliberately omits, so this clarification is itself conditional.
  const memoryActions = [...allowed].some((name) => name.startsWith("manage_memory."))
    ? " Для `manage_memory` разрешены только явно перечисленные выше actions; наличие одного action не разрешает остальные."
    : "";

  return `
<external_group_capabilities>
# Effective capabilities текущей внешней группы

Это полный и точный список реально разрешённых capabilities для текущего хода:
Effective allowlist: ${effectiveAllowlist}.

${usage}

  ${effectiveSkills.length === 0 ? "" : `Effective skills: ${effectiveSkillNames}.\n\n${skillUsage}`}

Используй capabilities только для указанного usage. Не вызывай, не предлагай и не утверждай, что можешь использовать инструменты, не перечисленные выше.${memoryActions}

Trusted-only skills Google Workspace не доступны во внешней группе: не предлагай и не используй их, даже если устаревший static descriptor оказался виден.
</external_group_capabilities>
`.trim();
}
