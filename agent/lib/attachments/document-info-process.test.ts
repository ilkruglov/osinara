/**
 * Page counting of an untrusted document in a process of its own (plan 2026-12-03, part 2; review
 * 4 December 2026).
 *
 * Constructs covered:
 * - The worker (`scripts/document-pages-worker.ts`) reads the document from stdin and answers with
 *   its kind and page count.
 * - A PDF whose page tree repeats a node (2.7 KB, hours of `pdf-lib` in the agent's own process) is
 *   killed at the time limit, and the reader says so.
 * - A process that keeps allocating stops at the address-space limit and is reported as failed.
 * - At most two counts run at once; the rest wait.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { build } from "esbuild";
import { PDFDocument } from "pdf-lib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDocumentInfoReader } from "./document-info-process.js";

// Built as `npm run build:runtime` builds it, packages left to `node_modules` (so the directory is
// inside the project): `tsx` needs WebAssembly, whose reservation the address-space limit refuses.
let directory = "";
let WORKER: string[] = [];
beforeAll(async () => {
  await mkdir(".tmp", { recursive: true });
  directory = await mkdtemp(join(process.cwd(), ".tmp", "document-pages-worker-"));
  const outfile = join(directory, "document-pages-worker.js");
  await build({
    bundle: true,
    entryPoints: ["scripts/document-pages-worker.ts"],
    format: "esm",
    logLevel: "silent",
    outfile,
    packages: "external",
    platform: "node",
    target: "node24",
  });
  WORKER = [outfile];
});
afterAll(async () => {
  await rm(directory, { force: true, recursive: true });
});

/** A page tree whose every node lists the same child twice: 2^depth visits for `pdf-lib`. */
function repeatedPageTree(depth: number): Uint8Array {
  const objects = [`1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`];
  for (let level = 0; level < depth; level += 1) {
    const child = level + 3;
    objects.push(
      `${level + 2} 0 obj << /Type /Pages /Kids [${child} 0 R ${child} 0 R] /Count 1 >> endobj`,
    );
  }
  objects.push(`${depth + 2} 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj`);
  return new TextEncoder().encode(
    `%PDF-1.4\n${objects.join("\n")}\ntrailer << /Root 1 0 R >>\n%%EOF\n`,
  );
}

describe("document info in a process of its own", () => {
  it("answers with the kind and page count of a document", async () => {
    const document = await PDFDocument.create();
    for (let page = 0; page < 3; page += 1) document.addPage([100, 100]);

    const outcome = await createDocumentInfoReader({ command: WORKER })(await document.save());

    expect(outcome).toEqual({ info: { kind: "pdf", mediaType: "application/pdf", pages: 3 } });
  }, 20_000);

  it("kills a count that runs past its time and says so", async () => {
    const started = performance.now();

    const outcome = await createDocumentInfoReader({ command: WORKER, timeoutMs: 3_000 })(
      repeatedPageTree(40),
    );

    expect(outcome).toEqual({ failed: "timeout" });
    expect(performance.now() - started).toBeLessThan(6_000);
  }, 20_000);

  it("stops a process that keeps allocating at the address-space limit", async () => {
    const outcome = await createDocumentInfoReader({
      command: ["-e", "const a = []; for (;;) a.push(new Uint8Array(1 << 26).fill(1));"],
      timeoutMs: 15_000,
    })(new Uint8Array(1));

    expect(outcome).toEqual({ failed: "crashed" });
  }, 20_000);

  it("runs at most two counts at once", async () => {
    const read = createDocumentInfoReader({
      command: ["-e", "setTimeout(() => process.stdout.write('null'), 700);"],
    });
    const started = performance.now();

    const outcomes = await Promise.all([1, 2, 3].map(() => read(new Uint8Array(1))));

    expect(outcomes).toEqual([{ info: null }, { info: null }, { info: null }]);
    // Two waves of 700 ms: the third waits for a free place.
    expect(performance.now() - started).toBeGreaterThanOrEqual(1_400);
  }, 20_000);
});
