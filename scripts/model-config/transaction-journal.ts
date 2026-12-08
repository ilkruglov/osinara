/**
 * Durable model configuration transaction journal.
 *
 * Exports:
 * - `ModelConfigTransactionJournal`: exact previous/candidate bytes, durable activation phase, and
 *   the services the change recreates (version 2; a version 1 journal is an agent-only change).
 * - `createTransactionJournal`: creates a versioned journal from trusted in-memory bytes.
 * - `parseTransactionJournal`: strictly validates and decodes persisted journal bytes.
 * - `serializeTransactionJournal`: emits deterministic bytes for durable persistence.
 * - `withJournalPhase`: advances a journal without changing its byte pairs.
 */
import { createHash } from "node:crypto";

import type { HostService } from "./contracts.js";
import { modelConfigError } from "./errors.js";
import { isRecord } from "../../agent/lib/json-value.js";

const JOURNAL_SCHEMA_VERSION = 2;
/** Written by binaries before 6 December 2026: the model config with the agent restart only. */
const AGENT_ONLY_JOURNAL_SCHEMA_VERSION = 1;
const HOST_SERVICES: readonly HostService[] = ["agent", "sandbox-egress-proxy", "sandbox-runner"];
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export type ModelConfigTransactionPhase = "activation_started" | "prepared" | "rollback_started";

interface JournalBytes {
  readonly base64: string;
  readonly sha256: string;
}

interface JournalPair {
  readonly config: JournalBytes;
  readonly env: JournalBytes;
}

export interface ModelConfigTransactionJournal {
  readonly candidateConfig: Buffer;
  readonly candidateEnv: Buffer;
  readonly phase: ModelConfigTransactionPhase;
  readonly previousConfig: Buffer;
  readonly previousEnv: Buffer;
  readonly services: readonly HostService[];
}

function invalidJournal(): never {
  throw modelConfigError(
    "OSINARA_MODEL_CONFIG_JOURNAL_INVALID",
    "Журнал транзакции конфигурации повреждён или имеет неподдерживаемый формат; требуется проверка оператором",
  );
}

function hasExactKeys(value: object, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function decodeBytes(value: unknown): Buffer {
  if (!isRecord(value) || !hasExactKeys(value, ["base64", "sha256"])) invalidJournal();
  if (
    typeof value.base64 !== "string" ||
    typeof value.sha256 !== "string" ||
    !BASE64_PATTERN.test(value.base64) ||
    !SHA256_PATTERN.test(value.sha256)
  ) {
    invalidJournal();
  }

  // Canonical base64 plus an independent digest detects truncation and non-canonical decoding.
  const bytes = Buffer.from(value.base64, "base64");
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (bytes.toString("base64") !== value.base64 || digest !== value.sha256) invalidJournal();
  return bytes;
}

function decodePair(value: unknown): readonly [Buffer, Buffer] {
  if (!isRecord(value) || !hasExactKeys(value, ["config", "env"])) invalidJournal();
  return [decodeBytes(value.config), decodeBytes(value.env)];
}

function encodeBytes(bytes: Buffer): JournalBytes {
  return {
    base64: bytes.toString("base64"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function createTransactionJournal(
  previousConfig: Buffer,
  previousEnv: Buffer,
  candidateConfig: Buffer,
  candidateEnv: Buffer,
  services: readonly HostService[],
): ModelConfigTransactionJournal {
  return {
    candidateConfig: Buffer.from(candidateConfig),
    candidateEnv: Buffer.from(candidateEnv),
    phase: "prepared",
    previousConfig: Buffer.from(previousConfig),
    previousEnv: Buffer.from(previousEnv),
    services: [...services],
  };
}

function decodeServices(value: unknown): readonly HostService[] {
  if (!Array.isArray(value) || value.length === 0) invalidJournal();
  const items: readonly unknown[] = value;
  const services: HostService[] = [];
  for (const item of items) {
    const service = HOST_SERVICES.find((known) => known === item);
    if (service === undefined || services.includes(service)) invalidJournal();
    services.push(service);
  }
  return services;
}

export function parseTransactionJournal(bytes: Buffer): ModelConfigTransactionJournal {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    invalidJournal();
  }
  if (!isRecord(value)) invalidJournal();
  const agentOnly =
    value.schemaVersion === AGENT_ONLY_JOURNAL_SCHEMA_VERSION &&
    hasExactKeys(value, ["candidate", "phase", "previous", "schemaVersion"]);
  const withServices =
    value.schemaVersion === JOURNAL_SCHEMA_VERSION &&
    hasExactKeys(value, ["candidate", "phase", "previous", "schemaVersion", "services"]);
  if (
    (!agentOnly && !withServices) ||
    (value.phase !== "prepared" &&
      value.phase !== "activation_started" &&
      value.phase !== "rollback_started")
  ) {
    invalidJournal();
  }

  // Decode all four values only after the outer shape and phase are proven exact.
  const [candidateConfig, candidateEnv] = decodePair(value.candidate);
  const [previousConfig, previousEnv] = decodePair(value.previous);
  const services = agentOnly ? (["agent"] as const) : decodeServices(value.services);
  return {
    candidateConfig,
    candidateEnv,
    phase: value.phase,
    previousConfig,
    previousEnv,
    services,
  };
}

export function serializeTransactionJournal(journal: ModelConfigTransactionJournal): Buffer {
  const candidate: JournalPair = {
    config: encodeBytes(journal.candidateConfig),
    env: encodeBytes(journal.candidateEnv),
  };
  const previous: JournalPair = {
    config: encodeBytes(journal.previousConfig),
    env: encodeBytes(journal.previousEnv),
  };
  return Buffer.from(
    JSON.stringify({
      candidate,
      phase: journal.phase,
      previous,
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      services: journal.services,
    }),
  );
}

export function withJournalPhase(
  journal: ModelConfigTransactionJournal,
  phase: ModelConfigTransactionPhase,
): ModelConfigTransactionJournal {
  return { ...journal, phase };
}
