import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export const schemaVersion = 5;

export function migrate(db: DatabaseSync) {
  const version = z.object({ user_version: z.number() }).parse(db.prepare("PRAGMA user_version").get()).user_version;
  if (version > schemaVersion) {
    throw new Error(`Database schema ${version} is newer than this server supports (${schemaVersion}). Use a compatible Octopi release.`);
  }
  if (version === schemaVersion) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (version < 1) db.exec(`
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
    if (version < 2) db.exec(`
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL, rules TEXT NOT NULL CHECK(json_valid(rules))
      );
      CREATE TABLE workspace_members (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('member','editor')),
        PRIMARY KEY(workspace_id,user_id)
      );
      CREATE TABLE workspace_agents (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        provider_id TEXT NOT NULL REFERENCES resources(id), definition TEXT NOT NULL CHECK(json_valid(definition))
      );
      ALTER TABLE conversations ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);
      ALTER TABLE conversations ADD COLUMN shared INTEGER NOT NULL DEFAULT 0 CHECK(shared IN (0,1));
      ALTER TABLE conversations ADD COLUMN member_moderation INTEGER CHECK(member_moderation IN (0,1));
      ALTER TABLE conversations ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX conversations_workspace ON conversations(workspace_id);
      CREATE TABLE conversation_members (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY(conversation_id,user_id)
      );
      ALTER TABLE messages ADD COLUMN author_id TEXT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE runs ADD COLUMN submitted_by TEXT REFERENCES users(id) ON DELETE SET NULL;
      CREATE INDEX queued_runs ON runs(conversation_id) WHERE status='queued';
      CREATE TABLE entra_identities (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL, object_id TEXT NOT NULL, roles TEXT NOT NULL CHECK(json_valid(roles)),
        UNIQUE(tenant_id,object_id)
      );
      CREATE TABLE entra_sign_ins (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, nonce TEXT NOT NULL, verifier TEXT NOT NULL,
        return_to TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
      PRAGMA user_version = 2;
    `);
    if (version < 3) db.exec(`
      ALTER TABLE conversations ADD COLUMN collaborative_history INTEGER NOT NULL DEFAULT 0 CHECK(collaborative_history IN (0,1));
      UPDATE conversations AS c SET collaborative_history=1 WHERE c.shared=1 OR c.workspace_id IS NOT NULL OR EXISTS (
        SELECT 1 FROM runs r WHERE r.conversation_id=c.id AND r.submitted_by<>c.user_id
      );
      PRAGMA user_version = 3;
    `);
    if (version < 4) db.exec(`
      CREATE TABLE plugin_installations (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        package_id TEXT NOT NULL, manifest TEXT NOT NULL CHECK(json_valid(manifest)),
        UNIQUE(user_id,package_id)
      );
      CREATE TABLE plugin_connections (
        installation_id TEXT NOT NULL REFERENCES plugin_installations(id) ON DELETE CASCADE,
        connection_key TEXT NOT NULL, resource_id TEXT NOT NULL UNIQUE REFERENCES resources(id) ON DELETE CASCADE,
        PRIMARY KEY(installation_id,connection_key)
      );
      ALTER TABLE conversations ADD COLUMN plugin_installation_id TEXT;
      ALTER TABLE conversations ADD COLUMN plugin_removed INTEGER NOT NULL DEFAULT 0 CHECK(plugin_removed IN (0,1));
      PRAGMA user_version = 4;
    `);
    if (version < 5) db.exec(`
      ALTER TABLE entra_identities ADD COLUMN profile TEXT CHECK(profile IS NULL OR json_valid(profile));
      PRAGMA user_version = 5;
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw new Error("Database migration failed; the transaction was rolled back. Restore a backup or use the previous release.", { cause: error });
  }
}
