/**
 * Page counting of an untrusted document in a short-lived process of its own (plan 2026-12-03,
 * part 2; review 4 December 2026).
 *
 * Exports:
 * - `DocumentInfoOutcome`: the document's kind and page count (`info`, null for bytes of no
 *   supported document), or why the count failed.
 * - `createDocumentInfoReader`: runs the worker (`scripts/document-pages-worker.ts`) on one document
 *   and reads its answer; at most two at a time, the rest wait.
 * - `documentInfoReader`: the production reader, on the worker `npm run build:runtime` builds into
 *   `.runtime/scripts/document-pages-worker.js`.
 *
 * Key constructs:
 * - `pdf-lib` walks a page tree without remembering the nodes it visited (a 2.7 KB PDF ran for
 *   hours) and inflates object streams without a bound (a 299 KB PDF took 590 MB); in the agent's
 *   process either would stop every chat. The worker is killed after 10 s, and `ulimit -v` limits
 *   its address space to 2 GiB: Node starts within it, and an allocation stops near 600 MB with a
 *   RangeError (measured 4 December 2026; the agent's container has no memory limit of its own).
 * - The worker gets only `PATH` from the environment: it parses untrusted bytes, and no secret of
 *   the agent's is needed for that.
 */
import { spawn } from "node:child_process";
import { resolve } from "node:path";

import type { DocumentInfo, DocumentKind } from "./document-pages.js";

export type DocumentInfoOutcome = { info: DocumentInfo | null } | { failed: "crashed" | "timeout" };

const TIMEOUT_MS = 10_000;
const ADDRESS_SPACE_KB = 2 * 1024 * 1024;
const HEAP_MB = 256;
/** The answer is one short JSON line; anything longer is not the worker's. */
const MAX_OUTPUT_CHARACTERS = 4_096;
const AT_ONCE = 2;
const KINDS: ReadonlySet<DocumentKind> = new Set(["docx", "legacy", "pdf", "pptx"]);

export function createDocumentInfoReader(options: {
  /** Node arguments that run the worker, after the interpreter itself. */
  command: readonly string[];
  timeoutMs?: number;
}): (bytes: Uint8Array) => Promise<DocumentInfoOutcome> {
  let running = 0;
  const waiting: (() => void)[] = [];
  const take = async () => {
    if (running < AT_ONCE) {
      running += 1;
      return;
    }
    // The place passes straight to the waiter: `running` stays as it is.
    await new Promise<void>((resume) => waiting.push(resume));
  };
  const release = () => {
    const next = waiting.shift();
    if (next === undefined) running -= 1;
    else next();
  };
  return async (bytes) => {
    await take();
    try {
      return await runWorker(bytes, options.command, options.timeoutMs ?? TIMEOUT_MS);
    } finally {
      release();
    }
  };
}

function runWorker(
  bytes: Uint8Array,
  command: readonly string[],
  timeoutMs: number,
): Promise<DocumentInfoOutcome> {
  return new Promise((settle) => {
    // `exec` replaces the shell, so the kill below reaches Node itself.
    const child = spawn(
      "/bin/sh",
      [
        "-c",
        `ulimit -v ${ADDRESS_SPACE_KB} && exec "$0" "$@"`,
        process.execPath,
        `--max-old-space-size=${HEAP_MB}`,
        ...command,
      ],
      { env: { PATH: process.env.PATH ?? "" }, stdio: ["pipe", "pipe", "ignore"] },
    );
    let output = "";
    let settled = false;
    const finish = (outcome: DocumentInfoOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle(outcome);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ failed: "timeout" });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.length > MAX_OUTPUT_CHARACTERS) child.kill("SIGKILL");
    });
    child.on("error", () => finish({ failed: "crashed" }));
    child.on("close", (code) => finish(code === 0 ? parsedAnswer(output) : { failed: "crashed" }));
    // A worker that dies before reading everything closes the pipe; its exit code tells why.
    child.stdin.on("error", () => undefined);
    child.stdin.end(bytes);
  });
}

function parsedAnswer(output: string): DocumentInfoOutcome {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    return { failed: "crashed" };
  }
  if (value === null) return { info: null };
  if (typeof value !== "object") return { failed: "crashed" };
  const { kind, mediaType, pages } = value as Record<string, unknown>;
  const validPages = pages === null || (typeof pages === "number" && Number.isInteger(pages));
  if (!KINDS.has(kind as DocumentKind) || typeof mediaType !== "string" || !validPages) {
    return { failed: "crashed" };
  }
  return { info: { kind: kind as DocumentKind, mediaType, pages: pages as number | null } };
}

export const documentInfoReader = createDocumentInfoReader({
  command: [resolve(process.cwd(), ".runtime/scripts/document-pages-worker.js")],
});
