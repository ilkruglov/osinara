/**
 * Images reach DeepSeek as `input_image`: the request body after the AI SDK and our transport.
 *
 * Constructs covered:
 * - An image file part of the user message (a photo of the current message or its reply target).
 * - A document referenced by its DeepSeek file id (plan 2026-12-03, part 2): `input_file` with
 *   `file_id` in the user message, for Word as for PDF (a bare id string passes PDF only).
 * - An image a tool returned (`toModelOutput` content), through a real tool step of the AI SDK loop:
 *   the step's DeepSeek response is parsed and the next request carries the image in the
 *   function output. The first version built that history by hand (review, 4 December 2026).
 */
import { generateText, jsonSchema, stepCountIs, tool, type ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import { createConfiguredLanguageModel } from "../model-transport.js";
import { workspaceImageModelOutput } from "../workspaces/workspace-image-inspection.js";

const USAGE = {
  input_tokens: 10,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 2,
  output_tokens_details: { reasoning_tokens: 1 },
  total_tokens: 12,
};

/** A DeepSeek Responses answer: reasoning, then a call of `look`. */
const LOOK_CALL = {
  id: "resp_0",
  model: "deepseek-flash",
  object: "response",
  output: [
    {
      content: [{ text: "Открою картинку.", type: "reasoning_text" }],
      id: "rs_1",
      summary: [],
      type: "reasoning",
    },
    {
      arguments: "{}",
      call_id: "call_1",
      id: "fc_1",
      name: "look",
      status: "completed",
      type: "function_call",
    },
  ],
  status: "completed",
  usage: USAGE,
};

const IMAGE_URL = "data:image/jpeg;base64,QUJD";

function capturingModel(bodies: unknown[], first?: unknown) {
  return createConfiguredLanguageModel({
    apiKey: "model-secret",
    fetch: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (first !== undefined && bodies.length === 1) {
        return new Response(JSON.stringify(first), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          id: "resp_1",
          model: "deepseek-flash",
          object: "response",
          output: [
            {
              content: [{ annotations: [], text: "Вижу", type: "output_text" }],
              id: "msg_1",
              role: "assistant",
              status: "completed",
              type: "message",
            },
          ],
          status: "completed",
          usage: {
            input_tokens: 10,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 2,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 12,
          },
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    },
    maxOutputTokens: 1_000,
    modelId: "deepseek-flash",
    transport: {
      baseUrl: "https://api.deepseek.com",
      protocol: "deepseek-responses",
      reasoning: { effort: "high" },
    },
  });
}

async function requestBody(messages: ModelMessage[]): Promise<{ input: unknown[] }> {
  const bodies: unknown[] = [];
  await generateText({ messages, model: capturingModel(bodies) });
  return bodies[0] as { input: unknown[] };
}

describe("images in the DeepSeek request", () => {
  it("sends a photo of the user message as input_image", async () => {
    const body = await requestBody([
      {
        content: [
          { text: "что на фото?", type: "text" },
          { data: "QUJD", filename: "current-1.jpg", mediaType: "image/jpeg", type: "file" },
        ],
        role: "user",
      },
    ]);

    expect(body.input[0]).toMatchObject({
      content: expect.arrayContaining([{ image_url: IMAGE_URL, type: "input_image" }]),
      role: "user",
    });
  });

  it("sends a document referenced by its file id as input_file", async () => {
    const body = await requestBody([
      {
        content: [
          { text: "что в договоре?", type: "text" },
          {
            data: { reference: { openai: "file-api-1" }, type: "reference" },
            filename: "contract.docx",
            mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            type: "file",
          },
        ],
        role: "user",
      },
    ]);

    expect(body.input[0]).toMatchObject({
      content: expect.arrayContaining([{ file_id: "file-api-1", type: "input_file" }]),
      role: "user",
    });
  });

  it("sends an image a tool returned as input_image in the next request", async () => {
    const bodies: unknown[] = [];
    await generateText({
      model: capturingModel(bodies, LOOK_CALL),
      prompt: "открой картинку",
      stopWhen: stepCountIs(2),
      tools: {
        look: tool({
          execute: async () => ({
            image: { base64: "QUJD", mediaType: "image/png" },
            path: "shots/look-1.png",
          }),
          inputSchema: jsonSchema<Record<string, never>>({
            additionalProperties: false,
            properties: {},
            type: "object",
          }),
          toModelOutput: ({ output }) => {
            const projected = workspaceImageModelOutput(output);
            if (projected.type !== "content") throw new Error("expected the image itself");
            // Eve's parts are a readonly list; the AI SDK takes its own array.
            return { type: "content", value: [...projected.value] };
          },
        }),
      },
    });

    const next = bodies[1] as { input: unknown[] };
    expect(next.input).toContainEqual(
      expect.objectContaining({
        call_id: "call_1",
        output: expect.arrayContaining([
          { image_url: "data:image/png;base64,QUJD", type: "input_image" },
        ]),
        type: "function_call_output",
      }),
    );
  });
});
