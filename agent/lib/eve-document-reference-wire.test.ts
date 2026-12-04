/**
 * Eve's session inbox carries a document referenced by its provider file id (plan 2026-12-03,
 * part 2; vendor edit in `vendor/eve/dist/src/execution/wire/session-inbox-wire.v1.js`).
 *
 * Constructs covered:
 * - A user file part whose `data` is the AI SDK's provider reference (`{type: "reference",
 *   reference: {openai: fileId}}`) is encoded for wire versions 1 and 0 and decoded back as it was:
 *   every delivery into a session goes through this encoder (`resumeSessionInbox`), and before the
 *   edit it threw `SessionInboxWireError` for every turn with a document.
 * - A reference that is not a map of provider names to ids is still refused.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

interface Wire {
  sessionInboxWire: {
    encode(command: unknown, target: { variant?: string; version: number }): unknown;
  };
}

interface Decoder {
  sessionInboxWire: { decode(value: unknown): { payloads?: { message?: unknown }[] } };
}

async function wire(): Promise<{ decode: Decoder; encode: Wire }> {
  const at = (file: string) =>
    pathToFileURL(resolve("vendor/eve/dist/src/execution/wire", file)).href;
  return {
    decode: (await import(at("session-inbox-wire.js"))) as Decoder,
    encode: (await import(at("session-inbox-encoder.js"))) as Wire,
  };
}

const MESSAGE = [
  { text: "<current_telegram_message>что в договоре?</current_telegram_message>", type: "text" },
  { text: "Документ из текущего сообщения:", type: "text" },
  {
    data: { reference: { openai: "file-api-efc1e5e6" }, type: "reference" },
    filename: "contract.pdf",
    mediaType: "application/pdf",
    type: "file",
  },
];

function send(message: unknown) {
  return { kind: "send", payload: { message } };
}

describe("a document reference in Eve's session inbox", () => {
  it("is encoded for wire versions 1 and 0 and decoded back as it was", async () => {
    const { decode, encode } = await wire();

    for (const target of [{ version: 1 }, { variant: "send", version: 0 }]) {
      const encoded = encode.sessionInboxWire.encode(send(MESSAGE), target);
      const decoded = decode.sessionInboxWire.decode(JSON.parse(JSON.stringify(encoded)));

      expect(decoded.payloads?.[0]?.message).toEqual(MESSAGE);
    }
  });

  it("still refuses a reference that is not a map of provider names to file ids", async () => {
    const { encode } = await wire();
    const broken = [
      {
        data: { reference: { openai: 42 }, type: "reference" },
        mediaType: "application/pdf",
        type: "file",
      },
    ];

    expect(() => encode.sessionInboxWire.encode(send(broken), { version: 1 })).toThrow(
      /wire version 1/u,
    );
  });
});
