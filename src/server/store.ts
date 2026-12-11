import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  agentSchema, mcpSchema, preferencesSchema, providerSchema, runEventSchema,
} from "../shared/contracts.ts";
import type {
  AgentInput, AgentView, ChatMessageView, ConversationView, McpInput, McpView,
  Preferences, ProviderInput, ProviderView, RunEvent, RunStatus, RunView, StoredRunEvent, UserView,
} from "../shared/contracts.ts";
import type { Message } from "../core/types.ts";
import { sessionHash, Vault } from "./crypto.ts";
import { HttpError } from "./errors.ts";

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
  input: z.string(), status: z.enum(["running", "awaiting-approval", "completed", "failed", "cancelled"]),
});
export type RunRecord = z.infer<typeof runRow>;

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

  constructor(filename: string, key: Buffer) {
    if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    this.vault = new Vault(key);
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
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
    this.db.exec("CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    try {
      const check = this.db.prepare("SELECT value FROM metadata WHERE key='vault-check'").get();
      if (check) {
        const value = z.object({ value: z.string() }).parse(check).value;
        if (this.vault.open(value, "octopi:vault-check") !== "octopi") throw new Error("Incorrect encryption key.");
      } else {
        this.db.prepare("INSERT INTO metadata(key,value) VALUES ('vault-check',?)")
          .run(this.vault.seal("octopi", "octopi:vault-check"));
      }
    } catch (error) {
      this.db.close();
      throw new Error("Could not unlock the database. Verify OCTOPI_ENCRYPTION_KEY and restore the correct key.", { cause: error });
    }
  }

  close() { this.db.close(); }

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

  createSession(userId: string, label: string) {
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    const expiresAt = now + 7 * 24 * 60 * 60 * 1_000;
    this.transaction(() => {
      this.db.prepare("DELETE FROM sessions WHERE expires_at<=?").run(now);
      this.db.prepare(`DELETE FROM sessions WHERE user_id=? AND id NOT IN
        (SELECT id FROM sessions WHERE user_id=? ORDER BY created_at DESC LIMIT 19)`).run(userId, userId);
      this.db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?)")
        .run(randomUUID(), sessionHash(token), userId, label.slice(0, 200), now, expiresAt);
    });
    return { token, expiresAt };
  }

  getSession(token: string) {
    const row = this.db.prepare(`SELECT users.id, users.username, sessions.id AS sessionId
      FROM sessions JOIN users ON users.id=sessions.user_id WHERE token_hash=? AND expires_at>?`)
      .get(sessionHash(token), Date.now());
    return row ? z.object({ id: z.string(), username: z.string(), sessionId: z.string() }).parse(row) : undefined;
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
    return this.resources(userId, "provider").map((row) => ({
      ...providerConfig.parse(JSON.parse(row.payload)), id: row.id, hasKey: row.secret !== null,
    }));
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
    if (dependent || conversation) throw new HttpError(409, "This provider is used by an agent or conversation.");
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
    return this.resources(userId, "mcp").map((row) => ({
      ...mcpConfig.parse(JSON.parse(row.payload)), id: row.id,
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
    this.db.prepare("DELETE FROM resources WHERE user_id=? AND id=?").run(userId, id);
  }

  createConversation(userId: string, agentId: string) {
    const agent = this.getAgent(userId, agentId);
    const id = randomUUID();
    this.db.prepare("INSERT INTO conversations VALUES (?,?,?,?,?,?,?)")
      .run(id, userId, agentId, agent.providerId, JSON.stringify(agent), "New conversation", Date.now());
    return id;
  }

  listConversations(userId: string): ConversationView[] {
    return this.db.prepare(`SELECT c.id,c.agent_id AS agentId,json_extract(c.agent_json,'$.name') AS agentName,
      c.title,c.updated_at AS updatedAt,
      (SELECT r.id FROM runs r WHERE r.conversation_id=c.id AND r.status IN ('running','awaiting-approval')) AS activeRunId
      FROM conversations c WHERE c.user_id=? ORDER BY c.updated_at DESC,c.rowid DESC`)
      .all(userId).map((row) => conversationRow.parse(row));
  }

  conversation(userId: string, id: string) {
    const row = this.db.prepare("SELECT agent_json AS agentJson FROM conversations WHERE user_id=? AND id=?")
      .get(userId, id);
    if (!row) throw new HttpError(404, "Conversation not found.");
    const { agentJson } = z.object({ agentJson: z.string() }).parse(row);
    return agentSchema.parse(JSON.parse(agentJson));
  }

  conversationDetail(userId: string, id: string) {
    const agent = this.conversation(userId, id);
    const conversation = this.listConversations(userId).find((item) => item.id === id);
    if (!conversation) throw new HttpError(404, "Conversation not found.");
    const messages: ChatMessageView[] = z.array(z.object({
      id: z.string(), role: z.enum(["user", "assistant"]), content: z.string(),
      status: z.enum(["pending", "complete", "failed", "cancelled"]),
      error: z.string().nullable(),
    })).parse(this.db.prepare(`SELECT m.id,m.role,m.content,m.status,
      (SELECT json_extract(e.body,'$.message') FROM runs r JOIN run_events e ON e.run_id=r.id
       WHERE r.assistant_message_id=m.id AND json_extract(e.body,'$.type')='error'
       ORDER BY e.seq DESC LIMIT 1) AS error
      FROM messages m WHERE m.conversation_id=? ORDER BY m.rowid`).all(id));
    const activeRun: RunView | null = conversation.activeRunId ? this.getRun(userId, conversation.activeRunId) : null;
    return { conversation, agent, messages, activeRun };
  }

  deleteConversation(userId: string, id: string) {
    this.conversation(userId, id);
    if (this.db.prepare("SELECT id FROM runs WHERE conversation_id=? AND status IN ('running','awaiting-approval')").get(id)) {
      throw new HttpError(409, "Cancel the active run before deleting this conversation.");
    }
    this.db.prepare("DELETE FROM conversations WHERE user_id=? AND id=?").run(userId, id);
  }

  beginRun(userId: string, conversationId: string, input: string): RunRecord {
    this.conversation(userId, conversationId);
    return this.transaction(() => {
      if (this.db.prepare("SELECT id FROM runs WHERE conversation_id=? AND status IN ('running','awaiting-approval')").get(conversationId)) {
        throw new HttpError(409, "This conversation already has an active run.");
      }
      const run: RunRecord = {
        id: randomUUID(), userId, conversationId, assistantMessageId: randomUUID(), input, status: "running",
      };
      this.db.prepare("INSERT INTO messages VALUES (?,?,?,?,?)")
        .run(randomUUID(), conversationId, "user", input, "complete");
      this.db.prepare("INSERT INTO messages VALUES (?,?,?,?,?)")
        .run(run.assistantMessageId, conversationId, "assistant", "", "pending");
      this.db.prepare("INSERT INTO runs VALUES (?,?,?,?,?,NULL)")
        .run(run.id, conversationId, run.assistantMessageId, input, "running");
      this.db.prepare(`UPDATE conversations SET updated_at=?,title=CASE WHEN title='New conversation'
        THEN ? ELSE title END WHERE id=?`).run(Date.now(), input.replace(/\s+/g, " ").slice(0, 70), conversationId);
      this.appendEvent(run.id, { type: "started", assistantMessageId: run.assistantMessageId });
      return run;
    });
  }

  getRun(userId: string, id: string): RunRecord {
    const row = this.db.prepare(`SELECT r.id,c.user_id AS userId,r.conversation_id AS conversationId,
      r.assistant_message_id AS assistantMessageId,r.input,r.status FROM runs r
      JOIN conversations c ON c.id=r.conversation_id WHERE c.user_id=? AND r.id=?`).get(userId, id);
    if (!row) throw new HttpError(404, "Run not found.");
    return runRow.parse(row);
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
    this.db.prepare("INSERT INTO run_events VALUES (?,?,?)").run(runId, seq, JSON.stringify(event));
  }

  events(runId: string, after = 0): StoredRunEvent[] {
    return this.db.prepare("SELECT seq,body FROM run_events WHERE run_id=? AND seq>? ORDER BY seq LIMIT 200")
      .all(runId, after).map((row) => {
        const parsed = z.object({ seq: z.number(), body: z.string() }).parse(row);
        const event = runEventSchema.parse(JSON.parse(parsed.body));
        return { seq: parsed.seq, event };
      });
  }

  appendText(runId: string, text: string) {
    this.db.prepare("UPDATE messages SET content=content||? WHERE id=(SELECT assistant_message_id FROM runs WHERE id=?)")
      .run(text, runId);
  }

  setRunStatus(id: string, status: RunStatus) {
    this.db.prepare("UPDATE runs SET status=? WHERE id=?").run(status, id);
  }

  finishRun(run: RunRecord, status: "completed" | "failed" | "cancelled", event: RunEvent, messages?: Message[]) {
    this.transaction(() => {
      this.db.prepare("UPDATE runs SET status=?,context_json=COALESCE(?,context_json) WHERE id=?")
        .run(status, messages ? JSON.stringify(messages) : null, run.id);
      this.db.prepare("UPDATE messages SET status=? WHERE id=?")
        .run(status === "completed" ? "complete" : status, run.assistantMessageId);
      this.db.prepare("UPDATE conversations SET updated_at=? WHERE id=?").run(Date.now(), run.conversationId);
      this.appendEvent(run.id, event);
    });
  }

  recoverInterruptedRuns() {
    const rows = this.db.prepare(`SELECT r.id,c.user_id AS userId,r.conversation_id AS conversationId,
      r.assistant_message_id AS assistantMessageId,r.input,r.status FROM runs r
      JOIN conversations c ON c.id=r.conversation_id WHERE r.status IN ('running','awaiting-approval')`).all();
    for (const row of rows) {
      const run = runRow.parse(row);
      this.finishRun(run, "failed", {
        type: "error", cancelled: false,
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

  resolveApproval(runId: string, id: string, approved: boolean) {
    const result = this.db.prepare("UPDATE approvals SET decision=? WHERE id=? AND run_id=? AND decision IS NULL")
      .run(approved ? 1 : 0, id, runId);
    if (!result.changes) throw new HttpError(409, "This approval is no longer pending.");
    const remaining = this.db.prepare("SELECT id FROM approvals WHERE run_id=? AND decision IS NULL LIMIT 1").get(runId);
    if (!remaining) this.setRunStatus(runId, "running");
    this.appendEvent(runId, { type: "approval-resolved", approvalId: id, approved });
  }
}
