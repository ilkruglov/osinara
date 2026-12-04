/**
 * The image a tool reads, as the model names it (shared by `inspect_workspace_image` and
 * `search_image`, plan 2026-12-03, part 3).
 *
 * Exports:
 * - `WORKSPACE_IMAGE_SOURCE_SCHEMA`: the object-shaped fields of an image source (no root anyOf in
 *   Eve descriptors).
 * - `requireImageLocation`: exactly one source (an attachment, a path or a Telegram message) and
 *   its scope, checked before any workspace authorization.
 */
import { z } from "zod";

import {
  requireOnlyFields,
  requiredEnum,
  requiredString,
  requiredUuid,
  toolInputError,
} from "../tool-input-validation.js";
import type { WorkspaceImageLocation } from "./workspace-image-source.js";

const SCOPES = ["personal", "family", "group"] as const;
const SOURCE_FIELDS = ["attachmentId", "path", "scope", "telegramMessageId"] as const;
const TELEGRAM_MESSAGE_ID_PATTERN = /^\d+$/u;

export const WORKSPACE_IMAGE_SOURCE_SCHEMA = {
  attachmentId: z
    .uuid()
    .describe(
      "UUID вложения из <telegram_attachment_refs> или журнала; не передавай вместе с path или telegramMessageId",
    )
    .optional(),
  path: z
    .string()
    .min(1)
    .max(512)
    .describe(
      "Путь относительно корня выбранного scope, например photos/image.png; не добавляй имя scope в начало",
    )
    .optional(),
  scope: z
    .enum(SCOPES)
    .describe("Обязательная область, относительно корня которой разрешается path"),
  telegramMessageId: z
    .string()
    .regex(TELEGRAM_MESSAGE_ID_PATTERN)
    .describe(
      "Числовой ID текущего Telegram-сообщения; не передавай вместе с attachmentId или path",
    )
    .optional(),
};

export function requireImageLocation(
  input: Record<string, unknown>,
  options: { errorCode: string; extraFields?: readonly string[]; toolName: string },
): WorkspaceImageLocation {
  const { errorCode, toolName } = options;
  requireOnlyFields(input, [...SOURCE_FIELDS, ...(options.extraFields ?? [])], toolName, errorCode);
  const { attachmentId, path, telegramMessageId } = input;
  const sourceCount = [attachmentId, path, telegramMessageId].filter(
    (value) => value !== undefined,
  ).length;
  if (sourceCount !== 1) {
    toolInputError(
      errorCode,
      `Для ${toolName} передайте ровно один источник: attachmentId, path или telegramMessageId`,
    );
  }
  const common = { scope: requiredEnum(input, "scope", SCOPES, errorCode) };
  if (attachmentId !== undefined) {
    return {
      ...common,
      attachmentId: requiredUuid(input, "attachmentId", errorCode, "attachmentId"),
    };
  }
  if (path !== undefined) {
    return {
      ...common,
      path: requiredString(input, "path", errorCode, "photos/image.png", { maxLength: 512 }),
    };
  }
  const messageId = requiredString(input, "telegramMessageId", errorCode, "773");
  if (!TELEGRAM_MESSAGE_ID_PATTERN.test(messageId)) {
    toolInputError(
      errorCode,
      'telegramMessageId должен быть строкой с числовым ID сообщения Telegram, например "773"',
    );
  }
  return { ...common, telegramMessageId: messageId };
}
