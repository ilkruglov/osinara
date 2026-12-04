import { toError } from "#shared/errors.js";
import { parseJsonValue } from "#shared/json.js";
import {
  authorizationPendingAsJsonObject,
  isAuthorizationPendingModelOutput,
  isAuthorizationSignal,
} from "#harness/authorization.js";
import { withToolOutputSerializationError } from "#harness/tool-output-serialization.js";
/* Osinara: the event of a tool result carries no image bytes. The model gets the image from the
   session history, where the payload blobs store it once; the stream stored every screenshot whole
   (review, 4 December 2026). An image is named by its type and the size of what was left out. */
function withoutImageBytes(e) {
  if (Array.isArray(e)) return e.map(withoutImageBytes);
  if (e === null || typeof e != `object`) return e;
  let t = Object.getPrototypeOf(e);
  if (t !== Object.prototype && t !== null) return e;
  if (typeof e.mediaType == `string` && e.mediaType.startsWith(`image/`)) {
    if (typeof e.base64 == `string`) {
      let { base64: n, ...r } = e;
      return { ...r, omittedBase64Characters: n.length };
    }
    if ((e.type === `file` || e.type === `media` || e.type === `image-data`) && e.data !== void 0) {
      let { data: n, ...r } = e;
      return { ...r, omittedData: !0 };
    }
  }
  let n = {};
  for (let [r, i] of Object.entries(e)) n[r] = withoutImageBytes(i);
  return n;
}
function toJsonValue(e) {
  return isAuthorizationSignal(e)
    ? parseJsonValue(
        authorizationPendingAsJsonObject({
          connections: e.challenges.map((e) => e.name),
        }),
      )
    : isAuthorizationPendingModelOutput(e)
      ? parseJsonValue(authorizationPendingAsJsonObject(e))
      : parseJsonValue(e === void 0 ? null : withoutImageBytes(e));
}
function createRuntimeToolResultFromValue(e) {
  let t = {
    callId: e.callId,
    kind: `tool-result`,
    output: toolResultOutputToJsonValue({
      output: {
        type: e.isError === !0 ? `error-json` : `json`,
        value: e.isError === !0 && e.output instanceof Error ? e.output.message : e.output,
      },
      toolCallId: e.callId,
      toolName: e.toolName,
    }),
    toolName: e.toolName,
  };
  return e.isError === !0 ? { ...t, isError: !0 } : t;
}
function createRuntimeToolResultFromStepResult(e) {
  return createRuntimeToolResultFromValue({
    callId: e.toolCallId,
    output: e.output,
    toolName: e.toolName,
  });
}
function createRuntimeToolResultFromToolError(t) {
  return createRuntimeToolResultFromValue({
    callId: t.toolCallId,
    isError: !0,
    output: toError(t.error),
    toolName: t.toolName,
  });
}
function createToolResultMessagePartFromToolError(t) {
  return {
    type: `tool-result`,
    toolCallId: t.toolCallId,
    toolName: t.toolName,
    output: { type: `error-text`, value: toError(t.error).message },
  };
}
function createRuntimeToolResultFromMessagePart(e) {
  return createRuntimeToolResultFromValue({
    callId: e.toolCallId,
    output: toolResultOutputToJsonValue({
      output: e.output,
      toolCallId: e.toolCallId,
      toolName: e.toolName,
    }),
    toolName: e.toolName,
    isError: isToolResultError(e.output),
  });
}
function toolResultOutputToJsonValue(e) {
  return withToolOutputSerializationError(
    {
      boundary: `action.result`,
      toolCallId: e.toolCallId,
      toolName: e.toolName,
    },
    () => {
      switch (e.output.type) {
        case `text`:
        case `error-text`:
          return e.output.value;
        case `json`:
        case `error-json`:
          return toJsonValue(e.output.value);
        case `execution-denied`:
          return {
            code: `TOOL_EXECUTION_DENIED`,
            message: e.output.reason ?? `Tool execution was denied.`,
          };
        case `content`:
          return toJsonValue(e.output.value);
      }
    },
  );
}
function isToolResultError(e) {
  return e.type === `error-json` || e.type === `error-text` || e.type === `execution-denied`;
}
export {
  createRuntimeToolResultFromMessagePart,
  createRuntimeToolResultFromStepResult,
  createRuntimeToolResultFromToolError,
  createRuntimeToolResultFromValue,
  createToolResultMessagePartFromToolError,
};
