import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Store } from "../src/server/store.ts";
import { createTenant, listTenants } from "../src/server/tenants.ts";
import { account, config, echo, eventually, password } from "./fixtures.ts";

const alpha = { id: "alpha", hostname: "alpha.example.test", port: 8301 };
const beta = { id: "beta", hostname: "beta.example.test", port: 8302 };
const composeSchema = z.object({
  services: z.object({ octopi: z.object({
    environment: z.record(z.string(), z.string()), volumes: z.array(z.string()),
    ports: z.array(z.object({ host_ip: z.string(), published: z.string() })),
  }) }),
  volumes: z.object({ data: z.object({ name: z.string() }) }),
  networks: z.object({ default: z.object({ name: z.string() }) }),
});

test("operator provisions independent deployments and reserves IDs, origins and listener ports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "octopi-tenants-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = (...args: string[]) => spawnSync(process.execPath, ["src/server/tenants.ts", ...args, "--registry", root], { encoding: "utf8" });
  const first = cli("create", "--id", alpha.id, "--hostname", alpha.hostname, "--port", String(alpha.port));
  assert.equal(first.status, 0, first.stderr);
  const [a] = listTenants(root);
  assert.ok(a);
  const b = createTenant(root, {
    ...beta, entraTenant: "936cf74e-0986-4f1f-a061-f00fba7d12b8", entraClient: "42511f88-d941-4e38-8d95-cf6f7621bc26",
  });
  const read = async (file: string) => composeSchema.parse(JSON.parse(await readFile(file, "utf8")));
  const [ac, bc] = await Promise.all([read(a.file), read(b.file)]);
  const { environment: aEnv, ...service } = ac.services.octopi;
  const bEnv = bc.services.octopi.environment;
  assert.equal(aEnv.OCTOPI_AUTH_MODE, "standalone");
  assert.equal(bEnv.OCTOPI_AUTH_MODE, "entra");
  assert.match(bEnv.OCTOPI_ENTRA_CLIENT_SECRET ?? "", /^\$\{OCTOPI_ENTRA_CLIENT_SECRET:/);
  assert.equal(loadConfig(aEnv).instanceId, alpha.id);
  assert.equal(Buffer.from(aEnv.OCTOPI_ENCRYPTION_KEY ?? "", "base64").length, 32);
  assert.notEqual(aEnv.OCTOPI_ENCRYPTION_KEY, bEnv.OCTOPI_ENCRYPTION_KEY);
  assert.notEqual(ac.volumes.data.name, bc.volumes.data.name);
  assert.notEqual(ac.networks.default.name, bc.networks.default.name);
  assert.deepEqual(service, { volumes: ["data:/app/data"], ports: [{ host_ip: "127.0.0.1", published: "8301" }] });
  assert.throws(() => createTenant(root, { ...alpha, hostname: "new.example.test" }), /ID is already/);
  assert.throws(() => createTenant(root, { ...beta, id: "third", hostname: alpha.hostname.toUpperCase() }), /hostname is already/);
  assert.throws(() => createTenant(root, { ...alpha, id: "third", hostname: "new.example.test" }), /port is already/);
  assert.throws(() => createTenant(root, { ...alpha, hostname: "127.0.0.1" }), /dedicated DNS hostname/);
  assert.throws(() => loadConfig({ ...aEnv, NODE_ENV: "development" }), /require production HTTPS/);
  const listing = cli("list");
  assert.equal(listing.status, 0);
  assert.deepEqual(JSON.parse(listing.stdout), [a, b]);
  for (const key of [aEnv.OCTOPI_ENCRYPTION_KEY, bEnv.OCTOPI_ENCRYPTION_KEY]) {
    assert.ok(key);
    assert.ok(!first.stdout.includes(key) && !listing.stdout.includes(key));
  }
});

test("tenant instances separate accounts, sessions, resources, chat context and plugin installs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "octopi-boundary-"));
  const closers: (() => Promise<void>)[] = [];
  t.after(async () => {
    await Promise.all(closers.map((close) => close()));
    await rm(root, { recursive: true, force: true });
  });
  async function instance({ id, hostname }: typeof alpha) {
    const publicOrigin = `https://${hostname}`;
    const settings = { ...config(join(root, id, "octopi.sqlite")), publicOrigin, instanceId: id, production: true };
    const { app, store } = await createApp({ config: settings, logger: false, backendFactory: () => ({ run: echo }) });
    closers.push(() => app.close());
    const user = await account(store, "same-user");
    const inject = (method: "GET" | "POST", url: string, cookie = "", payload?: object, host = hostname) =>
      app.inject({ method, url, headers: { host, cookie, origin: publicOrigin }, ...(payload ? { payload } : {}) });
    const login = await inject("POST", "/api/auth/login", "", { username: "same-user", password });
    assert.equal(login.statusCode, 200, login.body);
    const session = login.cookies.find(({ name }) => name === "__Host-octopi_session");
    assert.ok(session);
    return { store, user: user.user, inject, cookie: `${session.name}=${session.value}`, settings };
  }
  const a = await instance(alpha);
  const b = await instance(beta);
  const responseId = z.object({ id: z.string() });
  const create = async (url: string, body: object) => {
    const response = await a.inject("POST", url, a.cookie, body);
    assert.equal(response.statusCode, 201, response.body);
    return responseId.parse(response.json()).id;
  };
  const providerId = await create("/api/providers", {
    name: "Alpha provider", kind: "byok", protocol: "openai", baseUrl: "https://model.example",
    defaultModel: "model", apiKey: "alpha-fixture-key",
  });
  const agentId = await create("/api/agents", { name: "Alpha agent", providerId, model: "model", instructions: "Alpha private context" });
  const conversationId = await create("/api/conversations", { agentId });
  const run = (await a.inject("POST", `/api/conversations/${conversationId}/runs`, a.cookie, { input: "Alpha private interaction" })).json();
  await eventually(() => a.store.getRun(a.user.id, run.id).status === "completed" ? true : undefined);
  await create("/api/plugins", {
    format: "octopi.plugin.v1", id: "alpha-plugin", version: "1.0.0", name: "Alpha",
    skills: [{ id: "alpha", name: "Alpha", instructions: "Alpha skill" }],
  });
  assert.notEqual(a.user.id, b.user.id);
  assert.equal((await b.inject("GET", "/api/auth/me", a.cookie)).statusCode, 401);
  const misrouted = await b.inject("GET", "/api/auth/mode", "", undefined, alpha.hostname);
  assert.equal(misrouted.statusCode, 421);
  assert.equal((await b.inject("GET", `/api/conversations/${conversationId}`, b.cookie)).statusCode, 404);
  assert.equal((await b.inject("GET", `/api/runs/${run.id}/trace`, b.cookie)).statusCode, 404);
  assert.equal((await b.inject("GET", `/api/providers/${providerId}/models`, b.cookie)).statusCode, 404);
  assert.deepEqual((await b.inject("GET", "/api/plugins", b.cookie)).json().installed, []);
  assert.deepEqual((await b.inject("GET", "/api/agents", b.cookie)).json().agents, []);
  assert.throws(() => new Store(a.settings.database, a.settings.encryptionKey, b.settings), /different Octopi instance/);
  assert.throws(() => new Store(a.settings.database, a.settings.encryptionKey), /different Octopi instance/);
  assert.throws(() => new Store(a.settings.database, b.settings.encryptionKey, a.settings), /Could not unlock/);
  new Store(a.settings.database, a.settings.encryptionKey, a.settings).close();

  const existing = join(root, "existing.sqlite");
  const unmarked = new DatabaseSync(existing);
  try {
    unmarked.exec("CREATE TABLE existing_data (value TEXT)");
    assert.throws(() => new Store(existing, a.settings.encryptionKey, a.settings), /different Octopi instance/);
    assert.deepEqual(unmarked.prepare("SELECT name FROM sqlite_schema").all().map(({ name }) => name), ["existing_data"]);
  } finally { unmarked.close(); }
});
