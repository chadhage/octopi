import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export const schemaVersion = 1;

export function migrate(db: DatabaseSync) {
  const version = z.object({ user_version: z.number() }).parse(db.prepare("PRAGMA user_version").get()).user_version;
  if (version > schemaVersion) {
    throw new Error(`Database schema ${version} is newer than this server supports (${schemaVersion}). Use a compatible Octopi release.`);
  }
  if (version === schemaVersion) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      ALTER TABLE runs ADD COLUMN started_at INTEGER;
      ALTER TABLE runs ADD COLUMN finished_at INTEGER;
      ALTER TABLE run_events ADD COLUMN created_at INTEGER;
      CREATE TABLE provider_checks (
        provider_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
        model TEXT NOT NULL, revision TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('verified','failed')),
        checked_at INTEGER NOT NULL, code TEXT, message TEXT NOT NULL,
        PRIMARY KEY(provider_id,model)
      );
      PRAGMA user_version = 1;
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw new Error("Database migration failed; the transaction was rolled back. Restore a backup or use the previous release.", { cause: error });
  }
}
