/**
 * Persistent workspace image inspection tool.
 *
 * Export:
 * - Eve `inspect_workspace_image` tool: the image itself, from a path, the Telegram inbox, or an
 *   opaque journal reference, for the model to see.
 *
 * Key construct:
 * - The image source is checked by `workspace-image-input.ts`, shared with `search_image`.
 */
import { defineTool } from "eve/tools";
import { z } from "zod";

import { requireInputRecord } from "../tool-input-validation.js";
import { requireWorkspaceAuthorization } from "../workspaces/workspace-context.js";
import {
  requireImageLocation,
  WORKSPACE_IMAGE_SOURCE_SCHEMA,
} from "../workspaces/workspace-image-input.js";
import {
  inspectWorkspaceImage,
  workspaceImageModelOutput,
} from "../workspaces/workspace-image-inspection.js";

const INPUT_ERROR_CODE = "AGENT_WORKSPACE_IMAGE_INPUT_INVALID";

const TOOL_DESCRIPTION = [
  "Когда использовать: посмотреть изображение из workspace или Telegram, которого нет в текущем сообщении и в сообщении, на которое оно отвечает; их фото ты уже видишь в запросе.",
  "Не использовать: не передавай несколько источников и не используй tool для не-графических файлов.",
  'Вход: для фото из ленты или <telegram_attachment_refs> передай attachmentId; для Telegram-вложения по номеру сообщения {"telegramMessageId":"773","scope":"personal"}; для файла относительный path {"path":"photos/image.png","scope":"personal"}. Передавай ровно один источник.',
  "Результат: само изображение, его path и scope; Telegram bytes в workspace не сохраняются.",
  "Ошибка: исправь источник только если retryable=true.",
].join(" ");

export default defineTool({
  description: TOOL_DESCRIPTION,
  inputSchema: z.object(WORKSPACE_IMAGE_SOURCE_SCHEMA).passthrough(),
  async execute(input, ctx) {
    const location = requireImageLocation(
      requireInputRecord(input, "inspect_workspace_image", INPUT_ERROR_CODE),
      { errorCode: INPUT_ERROR_CODE, toolName: "inspect_workspace_image" },
    );
    return await inspectWorkspaceImage(requireWorkspaceAuthorization(ctx), location);
  },
  // The model sees the image itself, not a description of it (3 December 2026).
  toModelOutput: workspaceImageModelOutput,
});
