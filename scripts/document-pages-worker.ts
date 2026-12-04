/**
 * The kind and page count of one untrusted document, in a process of its own (plan 2026-12-03,
 * part 2; review 4 December 2026). The agent runs it through
 * `agent/lib/attachments/document-info-process.ts`, which limits its time and memory and kills it:
 * `pdf-lib` can run for hours or take gigabytes on a small crafted PDF.
 *
 * Reads the document from stdin and writes `documentInfo` as JSON to stdout.
 */
import { documentInfo } from "../agent/lib/attachments/document-pages.js";

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const bytes = Buffer.concat(chunks);
process.stdout.write(
  JSON.stringify(await documentInfo(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length))),
);
