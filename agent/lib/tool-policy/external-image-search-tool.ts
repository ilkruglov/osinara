/**
 * `search_image` in an external group (plan 2026-12-03, part 3).
 *
 * Export:
 * - `externalImageSearchTool`: the tool behind a live check of both rights it needs: the image
 *   right (the picture is the group's) and the search right (it goes to a web search), read in one
 *   snapshot of the group's policy right before the call.
 */
import { defineTool, type ToolDefinition } from "eve/tools";
import { z } from "zod";

import { AppError } from "../app-error.js";
import searchImage from "../tools/search_image.js";
import { authorizeCurrentExternalGroupCapability } from "./external-group-live-policy.js";
import { resolveExternalGroupPolicyIdentity } from "./external-group-policy.js";

type AnyToolDefinition = ToolDefinition<any, any>;

// The group's executable contract only: a trusted scope or example would plan a call that the
// workspace authorization refuses (review of part 3, 4 December 2026).
const EXTERNAL_PRESENTATION = {
  description: [
    "Найти картинку текущей внешней группы в интернете по самой картинке: кто или что на ней, какой это мем, фильм, место, товар, откуда она.",
    "Только для таких вопросов; чтобы просто посмотреть картинку, она уже есть в запросе или открывается inspect_workspace_image.",
    'Вход: ровно один источник группы, как у inspect_workspace_image, и необязательный question, например {"attachmentId":"00000000-0000-4000-8000-000000000042","scope":"group","question":"Из какого это фильма?"}.',
    "Возвращает found, answer по найденным страницам и sources (title, url, site); found=false значит, что по картинке ничего не нашлось, тогда опознание остаётся догадкой.",
  ].join(" "),
  inputSchema: z
    .object({
      attachmentId: z.uuid().optional(),
      path: z.string().min(1).max(512).optional(),
      question: z.string().max(300).optional(),
      scope: z.literal("group").describe("Область текущей внешней группы"),
      telegramMessageId: z.string().regex(/^\d+$/u).optional(),
    })
    .strict(),
};

export function externalImageSearchTool(): AnyToolDefinition {
  const definition = searchImage as unknown as AnyToolDefinition;
  return defineTool({
    ...definition,
    ...EXTERNAL_PRESENTATION,
    async execute(input, ctx) {
      const identity = resolveExternalGroupPolicyIdentity(ctx.session.auth);
      if (!identity) {
        throw new AppError(
          "AGENT_GROUP_TOOL_FORBIDDEN",
          "Этот инструмент не разрешён в текущей внешней группе. Обратитесь к владельцу агента",
        );
      }
      await authorizeCurrentExternalGroupCapability(identity, "inspect_workspace_image", {
        alsoRequired: ["web_search"],
      });
      return await definition.execute(input, ctx);
    },
  }) as unknown as AnyToolDefinition;
}
