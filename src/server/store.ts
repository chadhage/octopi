import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  agentSchema, connectionCheckSchema, conversationAgentSchema, mcpSchema, preferencesSchema, providerSchema, runEventSchema, runSummarySchema, userProfileSchema,
} from "../shared/contracts.ts";
import type {
  AgentInput, AgentView, ChatMessageView, ConversationDestination, ConversationView, McpInput, McpView,
  ConnectionCheck, Preferences, ProviderInput, ProviderView, RunEvent, RunStatus, RunView, StoredRunEvent, UserView,
} from "../shared/contracts.ts";
import type { Message } from "../core/types.ts";
import { sessionHash, Vault } from "./crypto.ts";
import { HttpError } from "./errors.ts";
import { migrate, schemaVersion } from "./migrations.ts";
import { Collaboration, entraRoles } from "./collaboration.ts";
import type { ServerConfig } from "./config.ts";

const resourceRow = z.object({
  id: z.string(), payload: z.string(), secret: z.string().nullable(),
});
const userRow = z.object({ id: z.string(), username: z.string(), passwordHash: z.string() });
const providerConfig = providerSchema.omit({ apiKey: true });
const mcpConfig = mcpSchema.omit({ headers: true });
const conversationRow = z.object({
  id: z.string(), agentId: z.string(), agentName: z.string(), title: z.string(),
  updatedAt: z.number(), activeRunId: z.string().nullable(),
});
const runRow = z.object({
  id: z.string(), userId: z.string(), conversationId: z.string(), assistantMessageId: z.string(),
  submittedBy: z.string().nullable(),
  input: z.string(), status: z.enum(["queued", "running", "awaiting-approval", "completed", "failed", "cancelled"]),
});
export type RunRecord = z.infer<typeof runRow>;
const runSelect = `SELECT r.id,c.user_id AS userId,r.conversation_id AS conversationId,
  r.assistant_message_id AS assistantMessageId,r.submitted_by AS submittedBy,r.input,r.status FROM runs r
  JOIN conversations c ON c.id=r.conversation_id`;

const messageSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("user"), content: z.string() }),
  z.object({
    role: z.literal("assistant"), content: z.string(),
    toolCalls: z.array(z.object({
      id: z.string(), name: z.string(), arguments: z.record(z.string(), z.unknown()),
    })).optional(),
  }),
  z.object({ role: z.literal("tool"), content: z.string(), toolCallId: z.string(), isError: z.boolean() }),
]);

export class Store {
  readonly db: DatabaseSync;
  readonly vault: Vault;
  readonly collaboration: Collaboration;

  constructor(filename: string, key: Buffer, config?: Pick<ServerConfig, "entra" | "collaboration" | "instanceId">) {
    this.collaboration = new Collaboration(this, config?.entra?.tenantId, config?.collaboration);
    if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    this.vault = new Vault(key);
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
      this.transaction(() => {
        const instanceId = config?.instanceId;
        const hasMetadata = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='metadata'").get();
        const bound = hasMetadata && this.db.prepare("SELECT value FROM metadata WHERE key='instance-id'").get();
        if ((bound && bound.value !== instanceId) || (!bound && instanceId &&
          this.db.prepare("SELECT 1 FROM sqlite_schema WHERE substr(name, 1, 7) <> 'sqlite_' LIMIT 1").get())) {
          throw new Error("Database belongs to a different Octopi instance. Check the tenant configuration and volume.");
        }
        this.db.exec("CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        const check = this.db.prepare("SELECT value FROM metadata WHERE key='vault-check'").get();
        try {
          if (check) {
            const value = z.object({ value: z.string() }).parse(check).value;
            if (this.vault.open(value, "octopi:vault-check") !== "octopi") throw new Error("Incorrect encryption key.");
          } else if (bound) {
            throw new Error("Missing encryption key marker.");
          } else {
            this.db.prepare("INSERT INTO metadata(key,value) VALUES ('vault-check',?)")
              .run(this.vault.seal("octopi", "octopi:vault-check"));
          }
        } catch (error) {
          throw new Error("Could not unlock the database. Verify OCTOPI_ENCRYPTION_KEY and restore the correct key.", { cause: error });
        }
        if (!bound && instanceId) {
          this.db.prepare("INSERT INTO metadata(key,value) VALUES ('instance-id',?)").run(instanceId);
        }
      });
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.initializeSchema();
      migrate(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private initializeSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS preferences (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        payload TEXT NOT NULL CHECK(json_valid(payload))
      );
      CREATE TABLE IF NOT EXISTS resources (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('provider','agent','mcp')),
        payload TEXT NOT NULL CHECK(json_valid(payload)), secret TEXT
      );
      CREATE INDEX IF NOT EXISTS resources_owner ON resources(user_id, kind);
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL, provider_id TEXT NOT NULL REFERENCES resources(id),
        agent_json TEXT NOT NULL CHECK(json_valid(agent_json)), title TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS conversations_owner ON conversations(user_id, updated_at);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_id);
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        assistant_message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        input TEXT NOT NULL, status TEXT NOT NULL, context_json TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_run ON runs(conversation_id)
        WHERE status IN ('running','awaiting-approval');
      CREATE TABLE IF NOT EXISTS run_events (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)), PRIMARY KEY(run_id,seq)
      );
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL, decision INTEGER
      );
    `);
  }

  close() { this.db.close(); }

  get schemaVersion() {
    return z.object({ user_version: z.number() }).parse(this.db.prepare("PRAGMA user_version").get()).user_version;
  }

  checkReadiness() {
    if (this.schemaVersion !== schemaVersion) throw new Error("The database schema is not supported by this server.");
    this.db.exec("SAVEPOINT octopi_readiness");
    try {
      const result = this.db.prepare("UPDATE metadata SET value=value WHERE key='vault-check'").run();
      if (result.changes !== 1) throw new Error("The database credential marker is missing.");
    } finally { this.db.exec("ROLLBACK TO octopi_readiness; RELEASE octopi_readiness"); }
  }

  diagnosticCounts(userId: string) {
    const counts = { providers: 0, agents: 0, mcpServers: 0, deviceSessions: this.listSessions(userId).length, activeRuns: 0 };
    for (const raw of this.db.prepare("SELECT kind,COUNT(*) AS count FROM resources WHERE user_id=? GROUP BY kind").all(userId)) {
      const row = z.object({ kind: z.enum(["provider", "agent", "mcp"]), count: z.number() }).parse(raw);
      if (row.kind === "provider") counts.providers = row.count;
      if (row.kind === "agent") counts.agents = row.count;
      if (row.kind === "mcp") counts.mcpServers = row.count;
    }
    counts.activeRuns = z.object({ count: z.number() }).parse(this.db.prepare(`SELECT COUNT(*) AS count FROM runs r
      JOIN conversations c ON c.id=r.conversation_id WHERE c.user_id=? AND r.status IN ('running','awaiting-approval')`).get(userId)).count;
    return counts;
  }

  transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createUser(username: string, passwordHash: string): UserView {
    if (this.findUser(username)) throw new HttpError(409, "That username already exists.");
    const user = { id: randomUUID(), username };
    this.db.prepare("INSERT INTO users VALUES (?,?,?)").run(user.id, username, passwordHash);
    return user;
  }

  findUser(username: string) {
    const row = this.db.prepare("SELECT id, username, password_hash AS passwordHash FROM users WHERE username=?")
      .get(username);
    return row ? userRow.parse(row) : undefined;
  }

  getUser(id: string) {
    return userRow.parse(this.db.prepare("SELECT id, username, password_hash AS passwordHash FROM users WHERE id=?").get(id));
  }

  createSession(userId: string, label: string, notAfter = Infinity) {
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    const expiresAt = Math.min(notAfter, now + 7 * 24 * 60 * 60 * 1_000);
    if (expiresAt <= now) throw new HttpError(401, "The identity session has expired.");
    this.transaction(() => {
      this.db.prepare("DELETE FROM sessions WHERE expires_at<=?").run(now);
      this.db.prepare(`DELETE FROM sessions WHERE user_id=? AND id NOT IN
        (SELECT id FROM sessions WHERE user_id=? ORDER BY created_at DESC LIMIT 19)`).run(userId, userId);
      this.db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?)")
        .run(randomUUID(), sessionHash(token), userId, label.slice(0, 200), now, expiresAt);
    });
    return { token, expiresAt };
  }

  getSession(token: string, tenantId?: string) {
    const row = this.db.prepare(`SELECT users.id, users.username, sessions.id AS sessionId,e.profile
      FROM sessions JOIN users ON users.id=sessions.user_id LEFT JOIN entra_identities e ON e.user_id=users.id
      WHERE token_hash=? AND expires_at>? AND e.tenant_id IS ? AND (? IS NULL OR
        EXISTS(SELECT 1 FROM json_each(e.roles) WHERE value=?))`)
      .get(sessionHash(token), Date.now(), tenantId ?? null, tenantId ?? null, entraRoles.user);
    if (!row) return undefined;
    const { profile, ...session } = z.object({
      id: z.string(), username: z.string(), sessionId: z.string(), profile: z.string().nullable(),
    }).parse(row);
    return { ...session, ...(profile === null ? {} : { profile: userProfileSchema.parse(JSON.parse(profile)) }) };
  }

  deleteSession(userId: string, id: string) {
    this.db.prepare("DELETE FROM sessions WHERE user_id=? AND id=?").run(userId, id);
  }

  listSessions(userId: string) {
    return z.array(z.object({
      id: z.string(), label: z.string(), createdAt: z.number(), expiresAt: z.number(),
    })).parse(this.db.prepare(`SELECT id,label,created_at AS createdAt,expires_at AS expiresAt
      FROM sessions WHERE user_id=? AND expires_at>? ORDER BY created_at DESC`).all(userId, Date.now()));
  }

  changePassword(userId: string, hash: string, currentSessionId: string) {
    this.transaction(() => {
      this.db.prepare("UPDATE users SET password_hash=? WHERE id=?").run(hash, userId);
      this.db.prepare("DELETE FROM sessions WHERE user_id=? AND id<>?").run(userId, currentSessionId);
    });
  }

  getPreferences(userId: string): Preferences {
    const row = this.db.prepare("SELECT payload FROM preferences WHERE user_id=?").get(userId);
    if (!row) return preferencesSchema.parse({});
    const { payload } = z.object({ payload: z.string() }).parse(row);
    return preferencesSchema.parse(JSON.parse(payload));
  }

  savePreferences(userId: string, input: Preferences) {
    if (input.defaultAgentId) this.getAgent(userId, input.defaultAgentId);
    this.db.prepare(`INSERT INTO preferences VALUES (?,?) ON CONFLICT(user_id)
      DO UPDATE SET payload=excluded.payload`).run(userId, JSON.stringify(input));
  }

  private resources(userId: string, kind: string) {
    return this.db.prepare("SELECT id,payload,secret FROM resources WHERE user_id=? AND kind=? ORDER BY rowid")
      .all(userId, kind).map((row) => resourceRow.parse(row));
  }

  private resource(userId: string, kind: string, id: string) {
    const row = this.db.prepare("SELECT id,payload,secret FROM resources WHERE user_id=? AND kind=? AND id=?")
      .get(userId, kind, id);
    if (!row) throw new HttpError(404, "Resource not found.");
    return resourceRow.parse(row);
  }

  private saveResource(userId: string, kind: string, id: string, payload: unknown, secret: string | null) {
    this.db.prepare(`INSERT INTO resources(id,user_id,kind,payload,secret) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,secret=excluded.secret
      WHERE resources.user_id=excluded.user_id AND resources.kind=excluded.kind`)
      .run(id, userId, kind, JSON.stringify(payload), secret);
  }

  listProviders(userId: string): ProviderView[] {
    return this.resources(userId, "provider").map((row) => {
      const provider = providerConfig.parse(JSON.parse(row.payload));
      return {
        ...provider, id: row.id, hasKey: row.secret !== null, revision: this.providerRevision(userId, row.id),
        verification: this.getConnectionCheck(userId, row.id, provider.defaultModel),
      };
    });
  }

  providerRevision(userId: string, id: string): string {
    const row = this.resource(userId, "provider", id);
    return createHash("sha256").update(row.payload).update("\0").update(row.secret ?? "").digest("hex");
  }

  getConnectionCheck(userId: string, id: string, model: string): ConnectionCheck | null {
    const revision = this.providerRevision(userId, id);
    const row = this.db.prepare(`SELECT model,status,checked_at AS checkedAt,code,message
      FROM provider_checks WHERE provider_id=? AND model=? AND revision=?`).get(id, model, revision);
    return row ? connectionCheckSchema.parse(row) : null;
  }

  saveConnectionCheck(userId: string, id: string, revision: string, check: ConnectionCheck) {
    if (revision !== this.providerRevision(userId, id)) {
      throw new HttpError(409, "The connection changed during verification. Run the test again.");
    }
    this.db.prepare(`INSERT INTO provider_checks VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(provider_id,model) DO UPDATE SET revision=excluded.revision,status=excluded.status,
      checked_at=excluded.checked_at,code=excluded.code,message=excluded.message`)
      .run(id, check.model, revision, check.status, check.checkedAt, check.code, check.message);
  }

  getProvider(userId: string, id: string) {
    const row = this.resource(userId, "provider", id);
    return {
      ...providerConfig.parse(JSON.parse(row.payload)), id,
      apiKey: row.secret ? this.vault.open(row.secret, `${userId}:${id}:provider`) : undefined,
    };
  }

  saveProvider(userId: string, input: ProviderInput, id: string = randomUUID()): string {
    const existing = this.db.prepare("SELECT id FROM resources WHERE id=?").get(id)
      ? this.resource(userId, "provider", id) : undefined;
    if (existing?.secret && input.apiKey !== null && !input.apiKey?.trim()) {
      const previous = providerConfig.parse(JSON.parse(existing.payload));
      const oldOrigin = previous.baseUrl ? new URL(previous.baseUrl).origin : "copilot";
      const newOrigin = input.baseUrl ? new URL(input.baseUrl).origin : "copilot";
      if (oldOrigin !== newOrigin || previous.protocol !== input.protocol) {
        throw new HttpError(400, "Re-enter or clear the credential when changing the endpoint origin or protocol.");
      }
    }
    const secret = input.apiKey === null ? null : input.apiKey?.trim()
      ? this.vault.seal(input.apiKey.trim(), `${userId}:${id}:provider`) : existing?.secret ?? null;
    this.saveResource(userId, "provider", id, providerConfig.parse(input), secret);
    return id;
  }

  deleteProvider(userId: string, id: string) {
    this.resource(userId, "provider", id);
    const dependent = this.db.prepare(`SELECT id FROM resources
      WHERE user_id=? AND kind='agent' AND json_extract(payload,'$.providerId')=? LIMIT 1`).get(userId, id);
    const conversation = this.db.prepare("SELECT id FROM conversations WHERE user_id=? AND provider_id=? LIMIT 1")
      .get(userId, id);
    const published = this.db.prepare("SELECT id FROM workspace_agents WHERE provider_id=? LIMIT 1").get(id);
    if (dependent || conversation || published) throw new HttpError(409, "This provider is used by an agent or conversation.");
    this.db.prepare("DELETE FROM resources WHERE user_id=? AND id=?").run(userId, id);
  }

  listAgents(userId: string): AgentView[] {
    return this.resources(userId, "agent").map((row) => ({ ...agentSchema.parse(JSON.parse(row.payload)), id: row.id }));
  }

  getAgent(userId: string, id: string): AgentView {
    const row = this.resource(userId, "agent", id);
    return { ...agentSchema.parse(JSON.parse(row.payload)), id };
  }

  saveAgent(userId: string, input: AgentInput, id: string = randomUUID()) {
    this.getProvider(userId, input.providerId);
    if (this.db.prepare("SELECT id FROM resources WHERE id=?").get(id)) this.resource(userId, "agent", id);
    this.saveResource(userId, "agent", id, input, null);
    return id;
  }

  deleteAgent(userId: string, id: string) {
    this.resource(userId, "agent", id);
    this.transaction(() => {
      const preferences = this.getPreferences(userId);
      if (preferences.defaultAgentId === id) this.savePreferences(userId, { ...preferences, defaultAgentId: null });
      this.db.prepare("DELETE FROM resources WHERE user_id=? AND id=?").run(userId, id);
    });
  }

  listMcp(userId: string): McpView[] {
    const managed = this.db.prepare("SELECT 1 FROM plugin_connections WHERE resource_id=?");
    return this.resources(userId, "mcp").map((row) => ({
      ...mcpConfig.parse(JSON.parse(row.payload)), id: row.id,
      ...(managed.get(row.id) ? { managedByPlugin: true } : {}),
      headerNames: row.secret ? Object.keys(z.record(z.string(), z.string()).parse(
        JSON.parse(this.vault.open(row.secret, `${userId}:${row.id}:mcp`)),
      )) : [],
    }));
  }

  getMcp(userId: string, id: string) {
    const row = this.resource(userId, "mcp", id);
    return {
      ...mcpConfig.parse(JSON.parse(row.payload)), id,
      headers: row.secret ? z.record(z.string(), z.string()).parse(
        JSON.parse(this.vault.open(row.secret, `${userId}:${id}:mcp`)),
      ) : {},
    };
  }

  saveMcp(userId: string, input: McpInput, id: string = randomUUID()) {
    const existing = this.db.prepare("SELECT id FROM resources WHERE id=?").get(id)
      ? this.resource(userId, "mcp", id) : undefined;
    if (existing && this.db.prepare("SELECT 1 FROM plugin_connections WHERE resource_id=?").get(id) &&
      mcpConfig.parse(JSON.parse(existing.payload)).url !== input.url) {
      throw new HttpError(409, "A plugin connection's endpoint is managed by its package.");
    }
    if (existing?.secret && input.headers === undefined) {
      const previous = mcpConfig.parse(JSON.parse(existing.payload));
      if (new URL(previous.url).origin !== new URL(input.url).origin) {
        throw new HttpError(400, "Re-enter or clear MCP headers when changing the endpoint origin.");
      }
    }
    const secret = input.headers === undefined ? existing?.secret ?? null
      : this.vault.seal(JSON.stringify(input.headers), `${userId}:${id}:mcp`);
    this.saveResource(userId, "mcp", id, mcpConfig.parse(input), secret);
    return id;
  }

  deleteMcp(userId: string, id: string) {
    this.resource(userId, "mcp", id);
    if (this.db.prepare("SELECT 1 FROM plugin_connections WHERE resource_id=?").get(id)) {
      throw new HttpError(409, "Remove the plugin to delete this connection.");
    }
    this.db.prepare("DELETE FROM resources WHERE user_id=? AND id=?").run(userId, id);
  }

  createConversation(userId: string, agentId: string, destination: ConversationDestination = { scope: "private" }, memberModeration?: boolean) {
    if (destination.scope !== "private") this.collaboration.requireScope(userId, destination.scope);
    const team = destination.scope === "workspace" ? this.collaboration.teamAgent(userId, destination.workspaceId, agentId) : undefined;
    if (memberModeration !== undefined && (destination.scope === "private" || (team && team.ownerId !== userId))) {
      throw new HttpError(403, "Only the shared conversation owner can set its moderation policy.");
    }
    this.collaboration.validateRules({ memberModeration });
    const agent = team?.agent ?? this.getAgent(userId, agentId);
    return this.insertConversation(team?.ownerId ?? userId, agentId, agent, destination, memberModeration);
  }

  createPluginConversation(userId: string, installationId: string, agent: AgentInput) {
    return this.insertConversation(userId, installationId, agentSchema.parse(agent), { scope: "private" }, undefined, installationId);
  }

  private insertConversation(userId: string, agentId: string, agent: AgentInput, destination: ConversationDestination,
    memberModeration?: boolean, installationId?: string) {
    const id = randomUUID();
    this.db.prepare(`INSERT INTO conversations(id,user_id,agent_id,provider_id,agent_json,title,updated_at,workspace_id,shared,member_moderation,collaborative_history,plugin_installation_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, userId, agentId, agent.providerId, JSON.stringify(agent), "New conversation", Date.now(),
        destination.scope === "workspace" ? destination.workspaceId : null, Number(destination.scope === "shared"),
        memberModeration === undefined ? null : Number(memberModeration), Number(destination.scope !== "private"), installationId ?? null);
    return id;
  }

  listConversations(userId: string): ConversationView[] {
    return this.conversationViews(userId);
  }

  private conversationViews(userId: string, id?: string): ConversationView[] {
    const rows = this.db.prepare(`SELECT c.id,c.agent_id AS agentId,json_extract(c.agent_json,'$.name') AS agentName,
      c.title,c.updated_at AS updatedAt,
      (SELECT r.id FROM runs r WHERE r.conversation_id=c.id AND r.status IN ('running','awaiting-approval')) AS activeRunId
      FROM conversations c WHERE (? IS NULL OR c.id=?) AND (c.user_id=? OR
        EXISTS(SELECT 1 FROM conversation_members m WHERE m.conversation_id=c.id AND m.user_id=?) OR
        EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=c.workspace_id AND m.user_id=?))
      ORDER BY c.updated_at DESC,c.rowid DESC`).all(id ?? null, id ?? null, userId, userId, userId);
    return rows.flatMap((row) => {
      const view = conversationRow.parse(row);
      const access = this.collaboration.conversation(userId, view.id);
      if (!access) return [];
      const { scope, workspaceId, owner, canModerate, memberModeration, queued, readOnly, pluginRemoved, personalPlugin } = access;
      return [{ ...view, collaboration: { scope, workspaceId, owner, canModerate, memberModeration, queued, readOnly, pluginRemoved, personalPlugin } }];
    });
  }

  conversation(userId: string, id: string) {
    const row = this.db.prepare("SELECT agent_json AS agentJson FROM conversations WHERE user_id=? AND id=?")
      .get(userId, id);
    if (!row) throw new HttpError(404, "Conversation not found.");
    const { agentJson } = z.object({ agentJson: z.string() }).parse(row);
    return agentSchema.parse(JSON.parse(agentJson));
  }

  conversationDetail(userId: string, id: string) {
    const access = this.collaboration.requireConversation(userId, id);
    const agent = this.conversation(access.ownerId, id);
    const [conversation] = this.conversationViews(userId, id);
    if (!conversation) throw new HttpError(404, "Conversation not found.");
    const messages: ChatMessageView[] = z.array(z.object({
      id: z.string(), role: z.enum(["user", "assistant"]), content: z.string(),
      status: z.enum(["queued", "pending", "complete", "failed", "cancelled"]),
      error: z.string().nullable(), author: z.string().nullable(),
    })).parse(this.db.prepare(`SELECT m.id,m.role,m.content,m.status,
      CASE WHEN m.role='user' AND ?=1 THEN COALESCE(u.username, (SELECT username FROM users WHERE id=?)) END AS author,
      (SELECT json_extract(e.body,'$.message') FROM runs r JOIN run_events e ON e.run_id=r.id
       WHERE r.assistant_message_id=m.id AND json_extract(e.body,'$.type')='error'
       ORDER BY e.seq DESC LIMIT 1) AS error
      FROM messages m LEFT JOIN users u ON u.id=m.author_id WHERE m.conversation_id=? ORDER BY m.rowid`)
      .all(Number(access.scope !== "private"), access.ownerId, id));
    const activeRun: RunView | null = conversation.activeRunId ? this.getRun(userId, conversation.activeRunId) : null;
    return { conversation, agent: access.owner ? agent : conversationAgentSchema.parse(agent), messages, activeRun };
  }

  deleteConversation(userId: string, id: string) {
    this.conversation(userId, id);
    if (this.db.prepare("SELECT id FROM runs WHERE conversation_id=? AND status IN ('queued','running','awaiting-approval')").get(id)) {
      throw new HttpError(409, "Wait for pending turns to finish before deleting this conversation.");
    }
    this.db.prepare("DELETE FROM conversations WHERE user_id=? AND id=?").run(userId, id);
  }

  beginRun(userId: string, conversationId: string, input: string): RunRecord {
    this.conversation(userId, conversationId);
    this.collaboration.requireWritable(userId, conversationId);
    return this.transaction(() => {
      if (this.db.prepare("SELECT id FROM runs WHERE conversation_id=? AND status IN ('running','awaiting-approval')").get(conversationId)) {
        throw new HttpError(409, "This conversation already has an active run.");
      }
      return this.insertTurn(userId, userId, conversationId, input, false);
    });
  }

  enqueueRun(userId: string, conversationId: string, input: string) {
    return this.transaction(() => {
      const access = this.collaboration.requireWritable(userId, conversationId);
      if (access.scope === "private") throw new HttpError(409, "This conversation does not accept queued turns.");
      this.collaboration.requireScope(userId, access.scope);
      this.collaboration.requireScope(access.ownerId, access.scope);
      if (access.queued >= 20) throw new HttpError(429, "This conversation already has 20 queued turns.");
      return this.insertTurn(access.ownerId, userId, conversationId, input, true);
    });
  }

  private insertTurn(ownerId: string, submittedBy: string, conversationId: string, input: string, queued: boolean): RunRecord {
    const now = Date.now();
    const run: RunRecord = {
      id: randomUUID(), userId: ownerId, submittedBy, conversationId, assistantMessageId: randomUUID(), input,
      status: queued ? "queued" : "running",
    };
    const insert = this.db.prepare("INSERT INTO messages(id,conversation_id,role,content,status,author_id) VALUES (?,?,?,?,?,?)");
    insert.run(randomUUID(), conversationId, "user", input, "complete", submittedBy);
    insert.run(run.assistantMessageId, conversationId, "assistant", "", queued ? "queued" : "pending", null);
    this.db.prepare(`INSERT INTO runs(id,conversation_id,assistant_message_id,input,status,started_at,submitted_by)
      VALUES (?,?,?,?,?,?,?)`).run(run.id, conversationId, run.assistantMessageId, input, run.status, queued ? null : now, submittedBy);
    this.db.prepare(`UPDATE conversations SET updated_at=?,revision=revision+1,title=CASE WHEN title='New conversation'
      THEN ? ELSE title END WHERE id=?`).run(now, input.replace(/\s+/g, " ").slice(0, 70), conversationId);
    if (!queued) this.appendEvent(run.id, { type: "started", assistantMessageId: run.assistantMessageId });
    return run;
  }

  readyQueuedRuns() {
    return this.db.prepare(`SELECT r.id,r.submitted_by AS submittedBy,c.user_id AS ownerId,r.conversation_id AS conversationId
      FROM runs r JOIN conversations c ON c.id=r.conversation_id WHERE r.status='queued' AND (
        c.plugin_removed=1 OR
        (c.workspace_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM workspace_agents a WHERE a.workspace_id=c.workspace_id AND a.id=c.agent_id))
        OR NOT EXISTS(
        SELECT 1 FROM runs earlier WHERE earlier.conversation_id=r.conversation_id AND
          (earlier.status IN ('running','awaiting-approval') OR (earlier.status='queued' AND earlier.rowid<r.rowid))))
      ORDER BY r.rowid`).all().map((row) => z.object({
        id: z.string(), submittedBy: z.string().nullable(), ownerId: z.string(), conversationId: z.string(),
      }).parse(row));
  }

  promoteRun(ownerId: string, id: string) {
    return this.transaction(() => {
      const run = this.getRun(ownerId, id);
      this.collaboration.requireWritable(ownerId, run.conversationId);
      const now = Date.now();
      this.db.prepare("UPDATE runs SET status='running',started_at=? WHERE id=?").run(now, id);
      this.db.prepare("UPDATE messages SET status='pending' WHERE id=?").run(run.assistantMessageId);
      this.db.prepare("UPDATE conversations SET revision=revision+1,updated_at=? WHERE id=?").run(now, run.conversationId);
      this.appendEvent(run.id, { type: "started", assistantMessageId: run.assistantMessageId });
      return { ...run, status: "running" as const };
    });
  }

  getRun(userId: string, id: string): RunRecord {
    const row = this.db.prepare(`${runSelect} WHERE r.id=?`).get(id);
    const run = row && runRow.parse(row);
    if (!run || !this.collaboration.conversation(userId, run.conversationId)) throw new HttpError(404, "Run not found.");
    return run;
  }

  listRuns(userId: string, conversationId: string) {
    this.collaboration.requireConversation(userId, conversationId);
    return this.db.prepare("SELECT id FROM runs WHERE conversation_id=? ORDER BY rowid DESC LIMIT 50")
      .all(conversationId).map((row) => this.runSummary(userId, z.object({ id: z.string() }).parse(row).id));
  }

  runSummary(userId: string, id: string) {
    const run = this.getRun(userId, id);
    const row = this.db.prepare(`SELECT r.started_at AS startedAt,r.finished_at AS finishedAt,
      json_extract(c.agent_json,'$.model') AS model,
      (SELECT MIN(created_at) FROM run_events WHERE run_id=r.id AND json_extract(body,'$.type')='delta') AS firstTokenAt,
      (SELECT SUM(json_extract(body,'$.usage.inputTokens')) FROM run_events WHERE run_id=r.id AND json_extract(body,'$.type')='usage') AS inputTokens,
      (SELECT SUM(json_extract(body,'$.usage.outputTokens')) FROM run_events WHERE run_id=r.id AND json_extract(body,'$.type')='usage') AS outputTokens,
      (SELECT COUNT(*) FROM run_events WHERE run_id=r.id AND json_extract(body,'$.type')='usage') AS usageReports,
      (SELECT json_extract(body,'$.message') FROM run_events WHERE run_id=r.id AND json_extract(body,'$.type')='error' ORDER BY seq DESC LIMIT 1) AS error,
      (SELECT json_extract(body,'$.code') FROM run_events WHERE run_id=r.id AND json_extract(body,'$.type')='error' ORDER BY seq DESC LIMIT 1) AS errorCode
      FROM runs r JOIN conversations c ON c.id=r.conversation_id WHERE r.id=?`).get(id);
    return runSummarySchema.parse({ ...row, ...run });
  }

  trace(userId: string, id: string, after = 0) {
    const run = this.runSummary(userId, id);
    const rows = this.db.prepare(`SELECT seq,body,created_at AS createdAt FROM run_events WHERE run_id=? AND seq>?
      AND json_extract(body,'$.type')<>'delta' ORDER BY seq LIMIT 101`).all(id, after);
    const events = rows.slice(0, 100).map((row) => {
      const item = z.object({ seq: z.number(), body: z.string(), createdAt: z.number().nullable() }).parse(row);
      return { seq: item.seq, createdAt: item.createdAt, event: runEventSchema.parse(JSON.parse(item.body)) };
    });
    return { run, events, nextCursor: rows.length > 100 ? events.at(-1)?.seq ?? null : null };
  }

  history(conversationId: string): Message[] {
    const row = this.db.prepare(`SELECT context_json AS context FROM runs WHERE conversation_id=?
      AND status IN ('completed','failed','cancelled') AND context_json IS NOT NULL
      ORDER BY rowid DESC LIMIT 1`).get(conversationId);
    if (!row) return [];
    const { context } = z.object({ context: z.string() }).parse(row);
    const history = z.array(messageSchema).parse(JSON.parse(context));
    const result: Message[] = [];
    for (let index = 0; index < history.length; index++) {
      const message = history[index];
      if (!message) continue;
      result.push(message);
      if (message.role !== "assistant" || !message.toolCalls?.length) continue;
      const recorded = new Set<string>();
      while (history[index + 1]?.role === "tool") {
        const toolMessage = history[++index];
        if (toolMessage?.role === "tool") {
          result.push(toolMessage); recorded.add(toolMessage.toolCallId);
        }
      }
      for (const call of message.toolCalls) {
        if (!recorded.has(call.id)) result.push({
          role: "tool", toolCallId: call.id, isError: true,
          content: "Previous run interrupted before a result was recorded. Side-effect status is unknown. Ask the user before retrying.",
        });
      }
    }
    return result;
  }

  checkpoint(runId: string, messages: Message[]) {
    this.db.prepare("UPDATE runs SET context_json=? WHERE id=?").run(JSON.stringify(messages), runId);
  }

  appendEvent(runId: string, event: RunEvent) {
    const { seq } = z.object({ seq: z.number() }).parse(
      this.db.prepare("SELECT COALESCE(MAX(seq),0)+1 AS seq FROM run_events WHERE run_id=?").get(runId),
    );
    this.db.prepare("INSERT INTO run_events(run_id,seq,body,created_at) VALUES (?,?,?,?)")
      .run(runId, seq, JSON.stringify(event), Date.now());
  }

  events(runId: string, after = 0): StoredRunEvent[] {
    return this.db.prepare("SELECT seq,body,created_at AS createdAt FROM run_events WHERE run_id=? AND seq>? ORDER BY seq LIMIT 200")
      .all(runId, after).map((row) => {
        const parsed = z.object({ seq: z.number(), body: z.string(), createdAt: z.number().nullable() }).parse(row);
        const event = runEventSchema.parse(JSON.parse(parsed.body));
        return { seq: parsed.seq, event, createdAt: parsed.createdAt };
      });
  }

  appendText(runId: string, text: string) {
    this.db.prepare("UPDATE messages SET content=content||? WHERE id=(SELECT assistant_message_id FROM runs WHERE id=?)")
      .run(text, runId);
  }

  setRunStatus(id: string, status: RunStatus) {
    this.db.prepare("UPDATE runs SET status=? WHERE id=?").run(status, id);
  }

  finishRun(run: RunRecord, status: "completed" | "failed" | "cancelled", event: RunEvent, messages?: Message[], text?: string) {
    this.transaction(() => {
      this.db.prepare("UPDATE runs SET status=?,context_json=COALESCE(?,context_json),finished_at=? WHERE id=?")
        .run(status, messages ? JSON.stringify(messages) : null, Date.now(), run.id);
      this.db.prepare("UPDATE messages SET status=?,content=COALESCE(?,content) WHERE id=?")
        .run(status === "completed" ? "complete" : status, text ?? null, run.assistantMessageId);
      this.db.prepare("UPDATE conversations SET updated_at=?,revision=revision+1 WHERE id=?").run(Date.now(), run.conversationId);
      this.appendEvent(run.id, event);
    });
  }

  recoverInterruptedRuns() {
    const rows = this.db.prepare(`${runSelect} WHERE r.status IN ('running','awaiting-approval')`).all();
    for (const row of rows) {
      const run = runRow.parse(row);
      this.finishRun(run, "failed", {
        type: "error", cancelled: false, code: "SERVER_RESTARTED",
        message: "Run interrupted by server restart. Tool calls were not replayed; start a new turn.",
      });
    }
    this.db.prepare("UPDATE approvals SET decision=0 WHERE decision IS NULL").run();
  }

  createApproval(runId: string, expiresAt: number) {
    const id = randomUUID();
    this.db.prepare("INSERT INTO approvals VALUES (?,?,?,NULL)").run(id, runId, expiresAt);
    this.setRunStatus(runId, "awaiting-approval");
    return id;
  }

  resolveApproval(runId: string, id: string, approved: boolean, actor?: string) {
    const result = this.db.prepare("UPDATE approvals SET decision=? WHERE id=? AND run_id=? AND decision IS NULL")
      .run(approved ? 1 : 0, id, runId);
    if (!result.changes) throw new HttpError(409, "This approval is no longer pending.");
    const remaining = this.db.prepare("SELECT id FROM approvals WHERE run_id=? AND decision IS NULL LIMIT 1").get(runId);
    if (!remaining) this.setRunStatus(runId, "running");
    this.appendEvent(runId, { type: "approval-resolved", approvalId: id, approved, ...(actor ? { actor } : {}) });
  }
}
