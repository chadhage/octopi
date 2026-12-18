import { pathToFileURL } from "node:url";
import { z } from "zod";
import { databaseUrl } from "./config.ts";
import type { Environment } from "./config.ts";
import { postgres, workspaceMigration, executionMigration } from "./db.ts";

export async function migrate(env: Environment = process.env): Promise<void> {
  const target = z.enum(["workspace", "execution"]).parse(env.MIGRATION_TARGET);
  const db = postgres(databaseUrl(target, env));
  try {
    await db.transaction(async (sql) => {
      await sql.query("SELECT pg_advisory_xact_lock(716284219)");
      await sql.query(target === "workspace" ? workspaceMigration : executionMigration);
    });
  } finally { await db.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await migrate();
}
