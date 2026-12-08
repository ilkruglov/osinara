/**
 * The owner's view of the family's members and their removal (plan 2026-12-08-product-fixes).
 *
 * Export:
 * - `manage_family_members`: `list` shows the family; `remove` takes one member out after the owner
 *   confirms it.
 *
 * Key constructs:
 * - Only in the owner's private chat; the executor checks the owner again under a lock
 *   (`familyMemberRepository.removeMember`), so a role lost while the approval waited does not act.
 * - The member is named by the exact values `list` returned: the repository removes only that
 *   membership and refuses a stale one, so an approval card can never stand for someone else.
 * - The removed person hears it once, in their private chat; a failed notice is logged and the
 *   removal stays. A replay of the same call tells nobody again.
 */
import { defineTool } from "eve/tools";
import { z } from "zod";

import { requirePrivateTelegramOwner } from "../family-context.js";
import { familyMemberRepository } from "../family-members/family-member-repository.js";
import { memoryReviewOwnerAlertTransport } from "../memory-review/memory-review-owner-alert-transport.js";
import {
  requireAction,
  requiredString,
  requireInputRecord,
  requireOnlyFields,
  toolInputError,
} from "../tool-input-validation.js";

const INPUT_ERROR_CODE = "AGENT_FAMILY_MEMBERS_INPUT_INVALID";
const TOOL_ACTIONS = ["list", "remove"] as const;
const REMOVE_FIELDS = [
  "action",
  "memberDisplayName",
  "memberSince",
  "memberTelegramUserId",
] as const;
const REMOVED_NOTICE =
  "Владелец семьи закрыл вам доступ ко мне. Если это ошибка, напишите ему: он может пригласить вас снова.";

const manageFamilyMembersSchema = z
  .object({
    action: z.enum(TOOL_ACTIONS).describe("Обязательный action: list или remove."),
    memberDisplayName: z
      .string()
      .optional()
      .describe("Только для remove: displayName участника точно из list."),
    memberSince: z
      .string()
      .optional()
      .describe("Только для remove: memberSince участника точно из list."),
    memberTelegramUserId: z
      .string()
      .optional()
      .describe("Только для remove: telegramUserId участника точно из list."),
  })
  .strict();

function requireManageFamilyMembersInput(input: unknown) {
  const payload = requireInputRecord(input, "manage_family_members", INPUT_ERROR_CODE);
  requireOnlyFields(payload, REMOVE_FIELDS, "manage_family_members", INPUT_ERROR_CODE);
  const action = requireAction(payload, "manage_family_members", TOOL_ACTIONS, INPUT_ERROR_CODE);
  // A model may fill the remove fields for list too: listing ignores them and binds nobody.
  if (action === "list") return { action } as const;
  const memberSince = requiredString(
    payload,
    "memberSince",
    INPUT_ERROR_CODE,
    "2026-12-01T10:00:00.000Z",
    { maxLength: 40 },
  );
  if (Number.isNaN(Date.parse(memberSince))) {
    toolInputError(INPUT_ERROR_CODE, "Поле memberSince должно быть датой точно из list");
  }
  return {
    action,
    member: {
      memberDisplayName: requiredString(payload, "memberDisplayName", INPUT_ERROR_CODE, "Анна", {
        maxLength: 200,
      }),
      memberSince,
      memberTelegramUserId: requiredString(
        payload,
        "memberTelegramUserId",
        INPUT_ERROR_CODE,
        "123456789",
        { maxLength: 64 },
      ),
    },
  } as const;
}

const TOOL_DESCRIPTION = [
  'Участники семьи. List без подтверждения: {"action":"list"} отдаёт telegramUserId, displayName, role и memberSince каждого.',
  'Remove убирает участника из семьи после подтверждения владельца: {"action":"remove","memberTelegramUserId":"123456789","memberDisplayName":"Анна","memberSince":"<из list>"}; все три значения бери точно из list, иначе запроси list снова. Владельца убрать нельзя. Доступ человека пропадает сразу, его личные данные остаются скрытыми и вернутся, если пригласить его снова; ему придёт короткое сообщение.',
].join(" ");

export default defineTool({
  approval: ({ toolInput }) =>
    requireManageFamilyMembersInput(toolInput).action === "remove"
      ? "user-approval"
      : "not-applicable",
  description: TOOL_DESCRIPTION,
  inputSchema: manageFamilyMembersSchema,
  async execute(input, ctx) {
    const parsed = requireManageFamilyMembersInput(input);
    const owner = requirePrivateTelegramOwner(ctx);
    if (parsed.action === "list") {
      return {
        members: await familyMemberRepository.listMembers(owner.familyId, owner.userId),
      };
    }
    const removed = await familyMemberRepository.removeMember({
      familyId: owner.familyId,
      ...parsed.member,
      operationKey: ctx.callId,
      removedBy: owner.userId,
    });
    let notified = false;
    if (!removed.replayed) {
      try {
        await memoryReviewOwnerAlertTransport.deliver({
          chatId: removed.telegramUserId,
          text: REMOVED_NOTICE,
        });
        notified = true;
      } catch (error) {
        console.error(
          JSON.stringify({
            code: "AGENT_FAMILY_MEMBER_REMOVAL_NOTICE_FAILED",
            error: error instanceof Error ? error.name : "UnknownError",
          }),
        );
      }
    }
    return { notified, removed: removed.displayName };
  },
});
