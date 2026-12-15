import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createApp } from "../src/server/app.ts";
import { backupDatabase } from "../src/server/backup.ts";
import { hashPassword, sessionHash, Vault, verifyPassword } from "../src/server/crypto.ts";
import { migrate } from "../src/server/migrations.ts";
import { Store } from "../src/server/store.ts";
import { diagnosticsSchema } from "../src/shared/contracts.ts";
import { account, agent, config, createAgent, password, request } from "./fixtures.ts";

test("a legacy database upgrades transactionally without losing credentials, history, or inventing timestamps", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "octopi-migration-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "legacy.sqlite");
  const key = randomBytes(32);
  const vault = new Vault(key);
  const userId = randomUUID(), providerId = randomUUID(), conversationId = randomUUID(), messageId = randomUUID(), runId = randomUUID();
  const hash = await hashPassword(password);
  const legacy = new DatabaseSync(filename);
  legacy.exec(`
    CREATE TABLE users(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE COLLATE NOCASE,password_hash TEXT NOT NULL);
    CREATE TABLE sessions(id TEXT PRIMARY KEY,token_hash TEXT NOT NULL UNIQUE,user_id TEXT NOT NULL,label TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL);
    CREATE TABLE resources(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,secret TEXT);
    CREATE TABLE conversations(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,agent_id TEXT NOT NULL,provider_id TEXT NOT NULL,agent_json TEXT NOT NULL,title TEXT NOT NULL,updated_at INTEGER NOT NULL);
    CREATE TABLE messages(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,role TEXT NOT NULL,content TEXT NOT NULL,status TEXT NOT NULL);
    CREATE TABLE runs(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,assistant_message_id TEXT NOT NULL,input TEXT NOT NULL,status TEXT NOT NULL,context_json TEXT);
    CREATE TABLE run_events(run_id TEXT NOT NULL,seq INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(run_id,seq));
    CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
  `);
  legacy.prepare("INSERT INTO users VALUES (?,?,?)").run(userId, "legacy-user", hash);
  legacy.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?)")
    .run(randomUUID(), sessionHash("legacy-fixture-session-token"), userId, "Legacy device", Date.now(), Date.now() + 3_600_000);
  legacy.prepare("INSERT INTO metadata VALUES ('vault-check',?)").run(vault.seal("octopi", "octopi:vault-check"));
  legacy.prepare("INSERT INTO resources VALUES (?,?,?,?,?)").run(providerId, userId, "provider", JSON.stringify({
    name: "Legacy provider", kind: "byok", protocol: "openai", baseUrl: "https://model.example/v1", defaultModel: agent.model,
  }), vault.seal("legacy-fixture-key", `${userId}:${providerId}:provider`));
  legacy.prepare("INSERT INTO conversations VALUES (?,?,?,?,?,?,?)").run(conversationId, userId, randomUUID(), providerId,
    JSON.stringify({ ...agent, providerId }), "Legacy conversation", 1);
  legacy.prepare("INSERT INTO messages VALUES (?,?,?,?,?)").run(messageId, conversationId, "assistant", "Retained reply", "complete");
  legacy.prepare("INSERT INTO runs VALUES (?,?,?,?,?,?)").run(runId, conversationId, messageId, "Legacy prompt", "completed",
    JSON.stringify([{ role: "user", content: "Legacy prompt" }, { role: "assistant", content: "Retained reply" }]));
  legacy.prepare("INSERT INTO run_events VALUES (?,?,?)").run(runId, 1, JSON.stringify({ type: "completed" }));
  legacy.close();
  const store = new Store(filename, key);
  try {
    assert.equal(store.schemaVersion, 5);
    assert.equal(await verifyPassword(password, store.getUser(userId).passwordHash), true);
    assert.equal(store.getSession("legacy-fixture-session-token")?.id, userId);
    assert.equal(store.getProvider(userId, providerId).apiKey, "legacy-fixture-key");
    assert.equal(store.conversationDetail(userId, conversationId).messages[0]?.content, "Retained reply");
    const trace = store.trace(userId, runId);
    assert.equal(trace.run.startedAt, null);
    assert.equal(trace.run.finishedAt, null);
    assert.equal(trace.events[0]?.createdAt, null);
  } finally { store.close(); }
  const reopened = new Store(filename, key);
  try { assert.equal(reopened.getProvider(userId, providerId).apiKey, "legacy-fixture-key"); }
  finally { reopened.close(); }
  const future = new DatabaseSync(filename);
  future.exec("PRAGMA user_version=99"); future.close();
  assert.throws(() => new Store(filename, key), /newer than this server supports/);
});

test("a failed schema upgrade rolls back every column change and the schema version", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE runs(id TEXT PRIMARY KEY);
      CREATE TABLE run_events(run_id TEXT,seq INTEGER,body TEXT);
      CREATE TABLE provider_checks(existing_column TEXT);
    `);
    assert.throws(() => migrate(db), /transaction was rolled back/);
    const columns = db.prepare("PRAGMA table_info(runs)").all().map((row) => row.name);
    assert.deepEqual(columns, ["id"]);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 0);
    assert.ok(!db.prepare("PRAGMA table_info(run_events)").all().some((row) => row.name === "created_at"));
  } finally { db.close(); }
});

test("v2 migration marks private chats with recorded collaborator turns", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE conversations(id TEXT PRIMARY KEY,user_id TEXT,shared INTEGER,workspace_id TEXT);
      CREATE TABLE runs(conversation_id TEXT,submitted_by TEXT);
      CREATE TABLE entra_identities(user_id TEXT PRIMARY KEY,tenant_id TEXT,object_id TEXT,roles TEXT);
      INSERT INTO conversations VALUES ('formerly-shared','owner',0,NULL),('always-private','owner',0,NULL),
        ('shared','owner',1,NULL),('team','owner',0,'workspace');
      INSERT INTO runs VALUES ('formerly-shared','member'),('always-private','owner');
      PRAGMA user_version=2;
    `);
    migrate(db);
    const flags = db.prepare("SELECT collaborative_history FROM conversations ORDER BY rowid").all();
    assert.deepEqual(flags.map((row) => row.collaborative_history), [1, 0, 1, 1]);
  } finally { db.close(); }
});

test("online backups include committed WAL changes, do not overwrite files, and restore into a fresh database", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "octopi-backup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "live.sqlite"), destination = join(directory, "backups", "snapshot.sqlite");
  const key = randomBytes(32);
  const store = new Store(source, key);
  try {
    const created = store.createUser("backup-user", await hashPassword(password));
    await backupDatabase(source, destination);
    store.createUser("after-backup", await hashPassword(password));
    const restored = new Store(destination, key);
    try {
      assert.equal(restored.getUser(created.id).username, "backup-user");
      assert.equal(restored.findUser("after-backup"), undefined);
    } finally { restored.close(); }
    await assert.rejects(backupDatabase(source, destination), /EEXIST/);
    await assert.rejects(backupDatabase(source, source), /must differ/);
  } finally { store.close(); }
});

test("the backup CLI creates explicit and default snapshots and rejects missing output arguments", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "octopi-backup-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "live.sqlite"), destination = join(directory, "snapshot.sqlite"), key = randomBytes(32);
  const store = new Store(source, key);
  try { store.createUser("backup-cli-user", await hashPassword(password)); } finally { store.close(); }
  const env = {
    ...process.env, NODE_ENV: "test", OCTOPI_DATABASE: source, OCTOPI_ENCRYPTION_KEY: key.toString("base64"),
    OCTOPI_PUBLIC_ORIGIN: "http://localhost:3000",
  };
  const run = (...args: string[]) => spawnSync(process.execPath, [resolve("src", "server", "backup.ts"), ...args],
    { cwd: directory, env, encoding: "utf8", timeout: 10_000 });
  const explicit = run("--output", destination);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.match(explicit.stdout, /Keep this private/);
  const restored = new Store(destination, key);
  try { assert.ok(restored.findUser("backup-cli-user")); } finally { restored.close(); }
  assert.equal(run("--output", destination).status, 1);
  const missing = run("--output");
  assert.equal(missing.status, 1); assert.match(missing.stderr, /requires a destination filename/);
  const automatic = run();
  assert.equal(automatic.status, 0, automatic.stderr);
  assert.equal((await readdir(join(directory, "backups"))).length, 1);
  const failed = join(directory, "failed.sqlite");
  await assert.rejects(backupDatabase(join(directory, "absent.sqlite"), failed));
  assert.equal(existsSync(failed), false);
});

test("readiness fails explicitly for a read-only database and diagnostics contain only allowlisted metadata", async (t) => {
  const { app, store } = await createApp({ config: config(), logger: false });
  t.after(() => app.close());
  const alice = await account(store);
  await createAgent(app, alice.cookie);
  assert.equal((await app.inject("/api/ready")).statusCode, 200);
  assert.equal((await app.inject("/api/diagnostics")).statusCode, 401);
  const response = await request(app, alice.cookie, "GET", "/api/diagnostics");
  const report = diagnosticsSchema.parse(response.json());
  assert.equal(report.counts.providers, 1);
  assert.equal(report.counts.agents, 1);
  assert.equal(report.readiness.status, "ready");
  for (const privateValue of ["fixture-key-not-a-real-credential", password, "https://model.example", alice.cookie]) {
    assert.ok(!response.body.includes(privateValue));
  }
  store.db.exec("PRAGMA query_only=ON");
  try {
    const failed = await app.inject("/api/ready");
    assert.equal(failed.statusCode, 503);
    assert.deepEqual(failed.json(), { status: "not-ready", code: "DATABASE_UNAVAILABLE" });
    assert.equal((await app.inject("/api/health")).statusCode, 200);
  } finally { store.db.exec("PRAGMA query_only=OFF"); }
});
