/**
 * DeepSeek Chat Completions request contract in thinking mode
 * (api-docs.deepseek.com/guides/thinking_mode).
 *
 * Exports:
 * - `normalizeDeepSeekChatRequest`: makes a request body the AI SDK built acceptable to DeepSeek
 *   while the model thinks.
 *
 * Key constructs:
 * - While it thinks, and with tools given, DeepSeek wants `reasoning_content` back on the
 *   assistant messages. The AI SDK sends the field only when there was reasoning text, and
 *   DeepSeek-V4.1-Flash-1214 sometimes calls a tool without any: the request then went out
 *   without the field, and DeepSeek refused it with 400 "The `reasoning_content` in the thinking
 *   mode must be passed back to the API" whenever it did not recognise the call as its own
 *   (15 December 2026; probes in `.tmp/diag/dec15/`: an empty string is accepted, a missing field
 *   is not). Every assistant message without the field gets an empty one.
 * - DeepSeek thinks unless the request switches thinking off: a request that names no thinking
 *   mode (a config without reasoning) needs the field as well. Only `thinking: disabled` leaves
 *   the messages alone; the API then takes them either way.
 * - `tool_choice: "auto"` is the default and is left out when thinking is asked for: DeepSeek
 *   rejects the field in thinking mode.
 */
import { asRecord, isRecord } from "../json-value.js";

export function normalizeDeepSeekChatRequest(
  init: RequestInit | undefined,
): RequestInit | undefined {
  if (typeof init?.body !== "string") return init;
  let body: unknown;
  try {
    body = JSON.parse(init.body);
  } catch {
    // Not a body this module understands: it goes to the provider as it is.
    return init;
  }
  if (!isRecord(body)) return init;
  const thinking = asRecord(body.thinking)?.type;
  if (thinking === "disabled") return init;
  let changed = false;
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (
        isRecord(message) &&
        message.role === "assistant" &&
        typeof message.reasoning_content !== "string"
      ) {
        message.reasoning_content = "";
        changed = true;
      }
    }
  }
  if (thinking === "enabled" && body.tool_choice === "auto") {
    delete body.tool_choice;
    changed = true;
  }
  return changed ? { ...init, body: JSON.stringify(body) } : init;
}
