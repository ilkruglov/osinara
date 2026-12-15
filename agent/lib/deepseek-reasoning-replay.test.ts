/**
 * DeepSeek Chat Completions: `reasoning_content` on the way back.
 *
 * Constructs covered:
 * - A tool call the model made without thinking goes back with an empty `reasoning_content`, with
 *   thinking set by the config and with no reasoning config at all (DeepSeek thinks by default).
 * - Every assistant message of the history gets the field; reasoning text that exists is kept.
 * - With thinking switched off, and for another provider, the request is left as the SDK built it.
 */
import { generateText, type ModelMessage, stepCountIs, tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { isRecord } from "./json-value.js";
import type { AgentModelTransport } from "./model-provider-config-schema.js";
import { createConfiguredLanguageModel } from "./model-transport.js";

type Reasoning = Extract<AgentModelTransport, { protocol: "openai-chat-completions" }>["reasoning"];

interface SentRequest {
  messages: Array<Record<string, unknown>>;
  /** As it was sent: an absent field stays `undefined`, an explicit `null` stays `null`. */
  thinking: unknown;
}

function completion(message: Record<string, unknown>, finishReason: string): Response {
  return Response.json({
    choices: [{ finish_reason: finishReason, index: 0, message }],
    created: 1,
    id: "chatcmpl-test",
    model: "deepseek-flash",
    object: "chat.completion",
    usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
  });
}

const answer = (): Response[] => [completion({ content: "Готово.", role: "assistant" }, "stop")];

/** A DeepSeek model whose requests are recorded and answered from `responses` in turn. */
function recordingModel(reasoning: Reasoning, responses: Response[], providerName = "deepseek") {
  const requests: SentRequest[] = [];
  const model = createConfiguredLanguageModel({
    apiKey: "deepseek-secret",
    fetch: async (_input, init) => {
      const body: unknown = JSON.parse(String(init?.body));
      // Every message is recorded as it went out: one that is not an object fails the test.
      const messages: unknown = isRecord(body) ? body.messages : undefined;
      if (!isRecord(body) || !Array.isArray(messages) || !messages.every(isRecord)) {
        throw new Error("Unexpected request body");
      }
      requests.push({ messages, thinking: body.thinking });
      const response = responses.shift();
      if (!response) throw new Error("Unexpected DeepSeek request");
      return response;
    },
    maxOutputTokens: 128_000,
    modelId: "deepseek-flash",
    transport: {
      baseUrl: "https://api.deepseek.com",
      protocol: "openai-chat-completions",
      providerName,
      reasoning,
    },
  });
  return { model, requests };
}

/** The model calls a tool with an empty `reasoning_content`, then answers. */
const toolCallWithoutThinking = (): Response[] => [
  completion(
    {
      content: "",
      reasoning_content: "",
      role: "assistant",
      tool_calls: [
        { function: { arguments: "{}", name: "get_time" }, id: "call_time_001", type: "function" },
      ],
    },
    "tool_calls",
  ),
  completion({ content: "Сейчас 12:00.", role: "assistant" }, "stop"),
];

const HISTORY: ModelMessage[] = [
  { content: "Первый вопрос", role: "user" },
  { content: "Ответ без рассуждения.", role: "assistant" },
  { content: "Второй вопрос", role: "user" },
  {
    content: [
      { text: "Думаю.", type: "reasoning" },
      { text: "Ответ с рассуждением.", type: "text" },
    ],
    role: "assistant",
  },
  { content: "Третий вопрос", role: "user" },
];

describe("DeepSeek reasoning_content replay", () => {
  // DeepSeek-V4.1-Flash-1214 sometimes calls a tool with an empty `reasoning_content`. The AI SDK
  // keeps no reasoning part for it and sent the next request without the field; DeepSeek then
  // answered 400 "The `reasoning_content` in the thinking mode must be passed back to the API"
  // whenever it did not recognise the call as its own (15 December 2026). With no reasoning
  // config the request names no thinking mode at all, and the API still wants the field back.
  it.each<{ config: string; reasoning: Reasoning; thinking: SentRequest["thinking"] }>([
    {
      config: "thinking set by the config",
      reasoning: { effort: "high", format: "deepseek", type: "effort" },
      thinking: { type: "enabled" },
    },
    {
      config: "no reasoning config, DeepSeek thinking by default",
      reasoning: null,
      // The request names no thinking mode at all: the field is absent, not null.
      thinking: undefined,
    },
  ])(
    "passes an empty reasoning back for a tool call made without thinking: $config",
    async ({ reasoning, thinking }) => {
      const { model, requests } = recordingModel(reasoning, toolCallWithoutThinking());

      await generateText({
        maxRetries: 0,
        model,
        prompt: "Который час?",
        stopWhen: stepCountIs(2),
        tools: {
          get_time: tool({ execute: async () => ({ time: "12:00" }), inputSchema: z.object({}) }),
        },
      });

      const replayed = requests[1]?.messages.find((message) => message.role === "assistant");
      expect(requests[1]?.thinking).toStrictEqual(thinking);
      expect(replayed).toMatchObject({ reasoning_content: "", role: "assistant" });
      expect(replayed?.tool_calls).toHaveLength(1);
    },
  );

  it("gives every assistant message of the history the field and keeps reasoning that exists", async () => {
    const { model, requests } = recordingModel(
      { effort: "high", format: "deepseek", type: "effort" },
      answer(),
    );

    await generateText({ maxRetries: 0, messages: HISTORY, model });

    expect(
      requests[0]?.messages.map((message) => [message.role, message.reasoning_content]),
    ).toEqual([
      ["user", undefined],
      ["assistant", ""],
      ["user", undefined],
      ["assistant", "Думаю."],
      ["user", undefined],
    ]);
  });

  it("leaves the request alone when thinking is switched off or the provider is another", async () => {
    const off = recordingModel({ format: "deepseek", type: "none" }, answer());
    const other = recordingModel(null, answer(), "another");

    await generateText({ maxRetries: 0, messages: HISTORY.slice(0, 3), model: off.model });
    await generateText({ maxRetries: 0, messages: HISTORY.slice(0, 3), model: other.model });

    expect(off.requests[0]?.thinking).toEqual({ type: "disabled" });
    for (const { requests } of [off, other]) {
      expect(requests[0]?.messages.some((message) => "reasoning_content" in message)).toBe(false);
    }
  });
});
