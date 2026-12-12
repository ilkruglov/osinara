/**
 * Workflow PostgreSQL bootstrap tests.
 *
 * Tests:
 * - Required isolated connection validation without implicit package fallbacks.
 * - Safe PostgreSQL password literal construction.
 * - Dedicated role/database creation and ownership conflict rejection.
 */
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  provisionWorkflowDatabase,
  quotePostgresLiteral,
  requireWorkflowDatabaseConfig,
  runWorkflowMigration,
} from "./migrate-workflow.js";

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalWorkflowUrl = process.env.WORKFLOW_POSTGRES_URL;

afterEach(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  if (originalWorkflowUrl === undefined) delete process.env.WORKFLOW_POSTGRES_URL;
  else process.env.WORKFLOW_POSTGRES_URL = originalWorkflowUrl;
});

describe("Workflow database configuration", () => {
  it("fails closed when the dedicated connection is absent", () => {
    process.env.DATABASE_URL = "postgresql://osinara:secret@postgres:5432/osinara";
    delete process.env.WORKFLOW_POSTGRES_URL;

    expect(() => requireWorkflowDatabaseConfig()).toThrowError(
      /AGENT_WORKFLOW_DATABASE_CONFIG_MISSING/u,
    );
  });

  it("accepts only the fixed role and database on the application PostgreSQL host", () => {
    process.env.DATABASE_URL = "postgresql://osinara:secret@postgres:5432/osinara";
    process.env.WORKFLOW_POSTGRES_URL =
      "postgresql://osinara_workflow:workflow%27secret@postgres:5432/osinara_workflow";

    expect(requireWorkflowDatabaseConfig()).toEqual({
      adminUrl: process.env.DATABASE_URL,
      workflowPassword: "workflow'secret",
      workflowUrl: process.env.WORKFLOW_POSTGRES_URL,
    });
    process.env.WORKFLOW_POSTGRES_URL = "postgresql://osinara:secret@postgres:5432/osinara";
    expect(() => requireWorkflowDatabaseConfig()).toThrowError(
      /AGENT_WORKFLOW_DATABASE_BOUNDARY_INVALID/u,
    );
  });

  it("quotes role passwords without allowing literal termination", () => {
    expect(quotePostgresLiteral("workflow'secret")).toBe("'workflow''secret'");
    expect(() => quotePostgresLiteral("bad\0secret")).toThrowError(
      /AGENT_WORKFLOW_DATABASE_PASSWORD_INVALID/u,
    );
  });
});

describe("provisionWorkflowDatabase", () => {
  it("creates a least-privilege role and its dedicated database", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ exists: false }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const client = {
      connect: vi.fn().mockResolvedValue(undefined),
      end: vi.fn().mockResolvedValue(undefined),
      query,
    };

    await provisionWorkflowDatabase(
      {
        adminUrl: "postgresql://osinara:secret@postgres:5432/osinara",
        workflowPassword: "workflow-secret",
        workflowUrl: "postgresql://osinara_workflow:workflow-secret@postgres:5432/osinara_workflow",
      },
      () => client,
    );

    // Two migrators starting on an empty server check and create the role one after the other.
    expect(query.mock.calls[0]?.[0]).toContain("pg_advisory_lock(");
    expect(query.mock.calls[2]?.[0]).toContain(
      "CREATE ROLE osinara_workflow LOGIN PASSWORD 'workflow-secret' NOSUPERUSER",
    );
    expect(query.mock.calls[4]?.[0]).toBe(
      "CREATE DATABASE osinara_workflow OWNER osinara_workflow",
    );
    expect(client.end).toHaveBeenCalledOnce();
  });

  it("keeps the lock until the schema migrations themselves have run", async () => {
    // The official bootstrap creates the schema without a lock of its own: released before it,
    // the lock let two migrators run the first migration together.
    const order: string[] = [];
    const client = {
      connect: vi.fn().mockResolvedValue(undefined),
      end: vi.fn(async () => void order.push("unlock")),
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ exists: true }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ owner: "osinara_workflow" }] }),
    };

    await provisionWorkflowDatabase(
      {
        adminUrl: "postgresql://osinara:secret@postgres:5432/osinara",
        workflowPassword: "workflow-secret",
        workflowUrl: "postgresql://osinara_workflow:workflow-secret@postgres:5432/osinara_workflow",
      },
      () => client,
      async () => void order.push("bootstrap"),
    );

    expect(order).toEqual(["bootstrap", "unlock"]);
  });

  it("runs the official bootstrap under the lock, from the entry point itself", async () => {
    process.env.DATABASE_URL = "postgresql://osinara:secret@postgres:5432/osinara";
    process.env.WORKFLOW_POSTGRES_URL =
      "postgresql://osinara_workflow:workflow-secret@postgres:5432/osinara_workflow";
    const order: string[] = [];
    const client = {
      connect: vi.fn().mockResolvedValue(undefined),
      end: vi.fn(async () => void order.push("unlock")),
      query: vi.fn().mockImplementation(async (sql: string) => {
        if (sql.includes("pg_advisory_lock(")) order.push("lock");
        if (sql.includes("pg_database")) return { rows: [{ owner: "osinara_workflow" }] };
        if (sql.includes("pg_roles")) return { rows: [{ exists: true }] };
        return { rows: [] };
      }),
    };
    let finishBootstrap = (): void => undefined;
    const bootstrap = vi.fn(async () => {
      order.push("bootstrap started");
      await new Promise<void>((resolve) => {
        finishBootstrap = resolve;
      });
      order.push("bootstrap ended");
    });

    const migration = runWorkflowMigration(() => client, bootstrap);
    await vi.waitFor(() => expect(bootstrap).toHaveBeenCalledTimes(1));
    // Still migrating: the lock is held until the bootstrap has ended, not merely begun.
    expect(order).toEqual(["lock", "bootstrap started"]);
    finishBootstrap();
    await migration;

    expect(order).toEqual(["lock", "bootstrap started", "bootstrap ended", "unlock"]);
  });

  it("takes the schema lock before it creates the migration ledger", () => {
    // `CREATE TABLE IF NOT EXISTS` run by two migrators at once on an empty database fails one of
    // them on the catalog's unique index: the lock has to come first.
    const source = readFileSync(new URL("./migrate.ts", import.meta.url), "utf8");
    const lock = source.indexOf("pg_advisory_lock(hashtextextended('osinara-schema-migrations'");
    const ledger = source.indexOf("CREATE TABLE IF NOT EXISTS schema_migrations");

    expect(lock).toBeGreaterThan(0);
    expect(ledger).toBeGreaterThan(lock);
  });

  it("rejects an existing Workflow database owned by another role", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ exists: true }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ owner: "osinara" }] });
    const client = {
      connect: vi.fn().mockResolvedValue(undefined),
      end: vi.fn().mockResolvedValue(undefined),
      query,
    };

    await expect(
      provisionWorkflowDatabase(
        {
          adminUrl: "postgresql://osinara:secret@postgres:5432/osinara",
          workflowPassword: "workflow-secret",
          workflowUrl:
            "postgresql://osinara_workflow:workflow-secret@postgres:5432/osinara_workflow",
        },
        () => client,
      ),
    ).rejects.toThrowError(/AGENT_WORKFLOW_DATABASE_OWNER_INVALID/u);
    expect(client.end).toHaveBeenCalledOnce();
  });
});
