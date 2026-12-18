import { Pool } from "pg";
import { readFileSync } from "node:fs";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import type { Principal } from "./auth.ts";

export interface Sql {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
}
export interface Database extends Sql {
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
export function postgres(connectionString: string): Database {
  const ca = process.env.DATABASE_SSL_CA_PEM ??
    (process.env.DATABASE_SSL_CA_FILE ? readFileSync(process.env.DATABASE_SSL_CA_FILE, "utf8") : undefined);
  if (ca) {
    const url = new URL(connectionString);
    for (const key of ["sslmode", "sslcert", "sslkey", "sslrootcert"]) url.searchParams.delete(key);
    connectionString = url.href;
  }
  const pool = new Pool({ connectionString, max: 10, connectionTimeoutMillis: 10_000, statement_timeout: 15_000,
    ...(ca ? { ssl: { ca, rejectUnauthorized: true } } : {}) });
  pool.on("error", () => { console.error(JSON.stringify({ level: "error", event: "database_pool_error" })); });
  return {
    query: (text, values) => pool.query(text, values),
    async transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
      const client: PoolClient = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally { client.release(); }
    },
    close: () => pool.end(),
  };
}
export function owner(principal: Principal): [string, string] {
  return [principal.issuer, principal.subject];
}

export const workspaceMigration = `
CREATE TABLE IF NOT EXISTS platform_agents (
 id uuid PRIMARY KEY, issuer text NOT NULL, subject text NOT NULL, agent jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS platform_agents_owner ON platform_agents(issuer,subject);
`;
export const executionMigration = `
CREATE TABLE IF NOT EXISTS platform_conversations (
 id uuid PRIMARY KEY, issuer text NOT NULL, subject text NOT NULL, agent jsonb NOT NULL,
 title text NOT NULL, messages jsonb NOT NULL DEFAULT '[]', created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS platform_conversations_owner ON platform_conversations(issuer,subject);
CREATE TABLE IF NOT EXISTS platform_runs (
 id uuid PRIMARY KEY, conversation_id uuid NOT NULL REFERENCES platform_conversations(id),
 request_id uuid NOT NULL, input text NOT NULL, status text NOT NULL DEFAULT 'queued'
 CHECK(status IN ('queued','running','completed','failed','cancelled')),
 error text, checkpoint jsonb, lease_token uuid, lease_until timestamptz, started_at timestamptz,
 cancel_requested boolean NOT NULL DEFAULT false, deadline timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(conversation_id,request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS platform_one_active_run ON platform_runs(conversation_id)
 WHERE status IN ('queued','running');
CREATE TABLE IF NOT EXISTS platform_commands (
 id bigserial PRIMARY KEY, run_id uuid NOT NULL UNIQUE REFERENCES platform_runs(id),
 claimed_at timestamptz
);
CREATE TABLE IF NOT EXISTS platform_events (
 id bigserial PRIMARY KEY, run_id uuid NOT NULL REFERENCES platform_runs(id),
 type text NOT NULL, data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS platform_events_replay ON platform_events(run_id,id);
CREATE TABLE IF NOT EXISTS platform_approvals (
 id uuid PRIMARY KEY, run_id uuid NOT NULL REFERENCES platform_runs(id), call jsonb NOT NULL,
 approved boolean, expires_at timestamptz NOT NULL DEFAULT now()+interval '5 minutes',
 created_at timestamptz NOT NULL DEFAULT now()
);
`;
