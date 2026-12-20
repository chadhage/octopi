import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createServer } from "node:net";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import EmbeddedPostgres from "embedded-postgres";
import Fastify from "fastify";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { buildApp } from "../src/platform/app.ts";
import { oidcAuthentication, HttpError } from "../src/platform/auth.ts";
import { configuration, databaseUrl, originFetch } from "../src/platform/config.ts";
import { executionMigration, postgres, workspaceMigration } from "../src/platform/db.ts";
import type { Database } from "../src/platform/db.ts";
import type { QueryResultRow } from "pg";
import { ExecutionStore, recoverHistory } from "../src/platform/store.ts";
import { backendFor, executeClaim, runWorker } from "../src/platform/worker.ts";
import type { PlatformAgent } from "../src/platform/contracts.ts";

const principal = { issuer: "https://id.example.test", subject: "alice" };
const agent: PlatformAgent = {
  id: randomUUID(), name: "Test", description: "", instructions: "Be helpful", model: "test-model",
  provider: "openai", maxSteps: 3, enabledTools: [],
};
const env = { SERVICE: "composition", OIDC_ISSUER: principal.issuer, OIDC_AUDIENCE: "api",
  OIDC_CLIENT_ID: "public-client", OIDC_SCOPE: "openid api" };

async function bounded<T>(work: Promise<T>, milliseconds: number, label: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(`${label} timed out`)), milliseconds);
    })]);
  } finally { clearTimeout(timeout); }
}

test("service database selection never falls back to the other service store", () => {
  const databases = { WORKSPACE_DATABASE_URL: "workspace", EXECUTION_DATABASE_URL: "execution" };
  assert.equal(databaseUrl("workspace", databases), "workspace");
  assert.equal(databaseUrl("worker", databases), "execution");
  assert.throws(() => databaseUrl("workspace", { EXECUTION_DATABASE_URL: "execution" }), /WORKSPACE_DATABASE_URL/);
  assert.throws(() => databaseUrl("composition", databases), /does not own/);
});

test("operator fetch rejects arbitrary origins and disables redirects", async () => {
  let redirects: RequestRedirect | undefined;
  const guarded = originFetch("https://models.example.test/v1", async (_input, init) => {
    redirects = init?.redirect;
    return new Response("{}");
  });
  await guarded("https://models.example.test/v1/chat/completions");
  assert.equal(redirects, "error");
  assert.throws(() => guarded("https://attacker.example.test"), /origin/);
});

test("provider selection rejects unknown providers, missing keys and malformed operator URLs", () => {
  assert.throws(() => backendFor("copilot", { ANTHROPIC_API_KEY: "not-a-real-key" }), /Invalid option/);
  assert.throws(() => backendFor("openai", {}), /Missing OPENAI_API_KEY/);
  assert.throws(() => backendFor("anthropic", {}), /Missing ANTHROPIC_API_KEY/);
  assert.throws(() => backendFor("openai", { OPENAI_BASE_URL: "file:///private", OPENAI_API_KEY: "not-a-real-key" }),
    /HTTP/);
});

test("configured providers discover models only at their operator endpoint with the matching authentication", async (t) => {
  const requests: { origin: string; authorization: string | null; apiKey: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push({
      origin: new URL(request.url).origin,
      authorization: request.headers.get("authorization"),
      apiKey: request.headers.get("x-api-key"),
    });
    return Response.json({
      data: [{ id: "operator-model", display_name: "Operator model", type: "model", created_at: "2026-01-01T00:00:00Z" }],
      has_more: false, first_id: "operator-model", last_id: "operator-model",
    });
  });
  const signal = new AbortController().signal;
  const openai = backendFor("openai", { OPENAI_BASE_URL: "https://openai.example.test/v1", OPENAI_API_KEY: "test-openai-key" });
  const anthropic = backendFor("anthropic", { ANTHROPIC_BASE_URL: "https://anthropic.example.test", ANTHROPIC_API_KEY: "test-anthropic-key" });
  assert.equal((await openai.listModels!(signal))[0]?.id, "operator-model");
  assert.equal((await anthropic.listModels!(signal))[0]?.id, "operator-model");
  assert.deepEqual(requests, [
    { origin: "https://openai.example.test", authorization: "Bearer test-openai-key", apiKey: null },
    { origin: "https://anthropic.example.test", authorization: "Bearer test-anthropic-key", apiKey: null },
  ]);
});

test("history repairs only missing results, never repeats an interrupted tool", () => {
  const history = recoverHistory([
    { role: "user", content: "Go" },
    { role: "assistant", content: "", toolCalls: [
      { id: "done", name: "first", arguments: {} }, { id: "missing", name: "second", arguments: {} },
    ] },
    { role: "tool", toolCallId: "done", content: "Recorded", isError: false },
  ]);
  assert.equal(history.length, 4);
  assert.deepEqual(history[2], { role: "tool", toolCallId: "done", content: "Recorded", isError: false });
  assert.equal(history[3]?.role, "tool");
  assert.match(history[3]?.content ?? "", /not retried/);
  assert.deepEqual(recoverHistory(history), history);
});

test("composition is public validated metadata and workspace fails closed without identity", async () => {
  const composition = await buildApp({ config: configuration(env), logger: false });
  const workspace = await buildApp({
    config: configuration({ ...env, SERVICE: "workspace" }), logger: false,
    db: { query: async () => { throw new Error("Must not query"); }, transaction: async () => { throw new Error("Must not query"); },
      close: async () => {} },
  });
  try {
    const response = await composition.inject("/api/composition");
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().features.map((feature: { id: string }) => feature.id), ["agents", "conversations"]);
    assert.equal((await workspace.inject("/api/workspace/agents")).statusCode, 503);
  } finally { await Promise.all([composition.close(), workspace.close()]); }
});

test("OIDC validates signature, issuer, audience, expiry and subject against remote JWKS", async () => {
  const identity = Fastify({ logger: false });
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "test", alg: "RS256", use: "sig" };
  let issuer = "";
  identity.get("/.well-known/openid-configuration", async () => ({ issuer, jwks_uri: `${issuer}/keys` }));
  identity.get("/keys", async () => ({ keys: [jwk] }));
  issuer = await identity.listen({ host: "127.0.0.1", port: 0 });
  try {
    const authenticate = await oidcAuthentication({ issuer, audience: "api" });
    const sign = async (claims: Record<string, unknown>, wrongKey = false) => new SignJWT({
      iss: issuer, aud: "api", sub: "alice", iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60, ...claims,
    }).setProtectedHeader({ alg: "RS256", kid: "test" }).sign(wrongKey ? other.privateKey : privateKey);
    const request = (token?: string) => ({ headers: token ? { authorization: `Bearer ${token}` } : {} }) as FastifyRequest;
    assert.deepEqual(await authenticate(request(await sign({}))), { issuer, subject: "alice" });
    for (const claims of [{ iss: "https://wrong.test" }, { aud: "wrong" }, { exp: 1 }, { sub: "" }, { sub: null }]) {
      await assert.rejects(authenticate(request(await sign(claims))), (error: unknown) =>
        error instanceof HttpError && error.statusCode === 401);
    }
    await assert.rejects(authenticate(request(await sign({}, true))), /Invalid access token/);
    await assert.rejects(authenticate(request()), /bearer token/);
  } finally { await identity.close(); }
});

test("gateway preserves bearer and replay headers, streams SSE and removes spoofed trust headers", async () => {
  const upstream = Fastify({ logger: false });
  let observed: FastifyRequest["headers"] = {};
  upstream.get("/api/execution/runs/example/events", async (request, reply) => {
    observed = request.headers;
    return reply.type("text/event-stream").send("id: 42\nevent: run\ndata: {\"type\":\"status\"}\n\n");
  });
  const url = await upstream.listen({ host: "127.0.0.1", port: 0 });
  const gateway = await buildApp({ config: configuration({ ...env, SERVICE: "gateway", EXECUTION_URL: url }), logger: false });
  try {
    const response = await gateway.inject({
      url: "/api/execution/runs/example/events?after=41",
      headers: { authorization: "Bearer user-token", "last-event-id": "41",
        "x-octopi-subject": "admin", "x-user-id": "admin", "x-auth-user": "admin",
        "x-forwarded-for": "spoofed", forwarded: "for=spoofed" },
    });
    assert.equal(response.statusCode, 200);
    assert.match(response.headers["content-type"] ?? "", /text\/event-stream/);
    assert.match(response.body, /id: 42/);
    assert.equal(observed.authorization, "Bearer user-token");
    assert.equal(observed["last-event-id"], "41");
    for (const header of ["x-octopi-subject", "x-user-id", "x-auth-user", "x-forwarded-for", "forwarded"]) {
      assert.equal(observed[header], undefined);
    }
    assert.match(String(observed["x-request-id"]), /^[a-f0-9-]{36}$/);
  } finally { await gateway.close(); await upstream.close(); }
});

const testUrl = process.env.PLATFORM_TEST_DATABASE_URL;
test("PostgreSQL: owner isolation, atomic turns, durable worker completion, leases and approvals", {
  timeout: 120_000,
}, async (context) => {
  let embedded: EmbeddedPostgres | undefined;
  const directory = resolve("data", `platform-test-${randomUUID()}`);
  let db: Database | undefined;
  const apps: FastifyInstance[] = [];
  context.after(async () => {
    const errors: unknown[] = [];
    for (const app of apps.reverse()) {
      try { await bounded(app.close(), 10_000, "API close"); } catch (error) { errors.push(error); }
    }
    if (db) {
      try {
        await bounded(db.query(`DROP TABLE IF EXISTS platform_approvals,platform_events,platform_commands,platform_runs,
          platform_conversations,platform_agents CASCADE`), 20_000, "Schema cleanup");
      } catch (error) { errors.push(error); }
      finally {
        try { await bounded(db.close(), 20_000, "Pool close"); } catch (error) { errors.push(error); }
      }
    }
    if (embedded) {
      try { await bounded(embedded.stop(), 20_000, "PostgreSQL stop"); } catch (error) { errors.push(error); }
      // On Windows PostgreSQL descendant handles can outlive the parent's exit event.
      try {
        await rm(directory, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "PostgreSQL integration cleanup failed");
  });
    let url = testUrl;
    if (!url) {
      const reservation = createServer();
      await new Promise<void>((done) => reservation.listen(0, "127.0.0.1", done));
      const address = reservation.address();
      if (!address || typeof address === "string") throw new Error("Unable to allocate a PostgreSQL port");
      const port = address.port;
      await new Promise<void>((done, reject) => reservation.close((error) => error ? reject(error) : done()));
      const password = randomUUID();
      embedded = new EmbeddedPostgres({
        databaseDir: directory, user: "postgres", password, port, persistent: true,
        onLog: () => {}, onError: () => {},
      });
      await bounded(embedded.initialise(), 30_000, "PostgreSQL initialise");
      await bounded(embedded.start(), 30_000, "PostgreSQL start");
      const client = embedded.getPgClient("postgres", "127.0.0.1");
      try {
        await bounded(client.connect(), 10_000, "Bootstrap connect");
        await bounded(client.query("CREATE DATABASE platform_test"), 10_000, "Bootstrap database");
      } finally { await bounded(client.end(), 10_000, "Bootstrap disconnect"); }
      url = `postgresql://postgres:${password}@127.0.0.1:${port}/platform_test`;
    }
    db = postgres(url);
    await db.query(workspaceMigration);
    await db.query(executionMigration);
    const store = new ExecutionStore(db);
    const alice = { ...principal, subject: randomUUID() };
    const sameSubjectDifferentIssuer = { ...alice, issuer: "https://other.example.test" };
    const conversation = await store.create(alice, agent);
    await assert.rejects(store.detail(sameSubjectDifferentIssuer, conversation.id), /not found/);
    const requestId = randomUUID();
    const submissions = await Promise.all([
      store.turn(alice, conversation.id, "hello", requestId),
      store.turn(alice, conversation.id, "hello", requestId),
    ]);
    assert.equal(submissions[0]!.id, submissions[1]!.id);
    await assert.rejects(store.turn(alice, conversation.id, "different", requestId), /different input/);
    await assert.rejects(store.turn(alice, conversation.id, "overlap", randomUUID()), /already active/);
    await assert.rejects(store.run(sameSubjectDifferentIssuer, submissions[0]!.id), /not found/);
    const claims = await Promise.all([store.claim(), store.claim()]);
    assert.equal(claims.filter(Boolean).length, 1);
    const claim = claims.find((value) => value !== undefined)!;
    assert.equal(await store.heartbeat({ ...claim, leaseToken: randomUUID() }), false);
    const approval = await store.requestApproval(claim, { id: "call", name: "tool", arguments: {} });
    await assert.rejects(store.approve(sameSubjectDifferentIssuer, claim.id, approval.id, true), /not found/);
    assert.equal(await store.decision(claim, approval.id), null);
    await store.approve(alice, claim.id, approval.id, true);
    assert.equal(await store.decision(claim, approval.id), true);
    await assert.rejects(store.approve(alice, claim.id, approval.id, false), /already resolved/);
    const expiredApproval = await store.requestApproval(claim, { id: "expired", name: "tool", arguments: {} });
    await db.query(`UPDATE platform_approvals SET expires_at=now()-interval '1 second' WHERE id=$1`, [expiredApproval.id]);
    assert.equal(await store.decision(claim, expiredApproval.id), false);
    await assert.rejects(store.approve(alice, claim.id, expiredApproval.id, true), /expired/);
    await executeClaim(store, claim, new AbortController().signal, {
      backend: () => ({ run: async (request) => {
        request.emit({ type: "delta", text: "Hello" });
        const messages = [...request.messages, { role: "assistant" as const, content: "Hello" }];
        request.checkpoint(messages);
        return { text: "Hello", messages };
      } }),
    });
    assert.equal((await store.run(alice, claim.id)).status, "completed");
    const events = await store.events(claim.id, 0);
    assert.ok(events.some((event) => event.type === "delta"));
    const last = events.at(-1)!;
    assert.deepEqual(await store.events(claim.id, last.id), []);
    const second = await store.turn(alice, conversation.id, "again", randomUUID());
    const expired = (await store.claim())!;
    await store.checkpoint(expired, [
      { role: "assistant", content: "", toolCalls: [{ id: "uncertain", name: "write", arguments: {} }] },
    ]);
    await db.query(`UPDATE platform_runs SET lease_until=now()-interval '1 second' WHERE id=$1`, [second.id]);
    assert.equal(await store.heartbeat(expired), false);
    await assert.rejects(store.emit(expired, "delta", { text: "stale" }), /lease/);
    await store.reap();
    assert.equal((await store.run(alice, second.id)).error, "interrupted");
    assert.equal(await store.claim(), undefined);
    assert.match((await store.detail(alice, conversation.id)).messages.at(-1)?.content ?? "", /not retried/);
    const third = await store.turn(alice, conversation.id, "cancel", randomUUID());
    assert.equal((await store.cancel(alice, third.id)).status, "cancelled");
    assert.equal(await store.claim(), undefined);
    await store.turn(alice, conversation.id, "deadline", randomUUID());
    const deadline = (await store.claim())!;
    await db.query(`UPDATE platform_runs SET deadline=now()-interval '1 second' WHERE id=$1`, [deadline.id]);
    await store.finish(deadline, "completed");
    assert.equal((await store.run(alice, deadline.id)).status, "failed");
    assert.equal((await store.run(alice, deadline.id)).error, "interrupted");
    await store.turn(alice, conversation.id, "provider failure", randomUUID());
    const failed = (await store.claim())!;
    const logs: Record<string, unknown>[] = [];
    await executeClaim(store, failed, new AbortController().signal, {
      backend: () => ({ run: async () => { throw new Error("sensitive provider response and fake-secret"); } }),
      log: (event) => { logs.push(event); },
    });
    const failedRun = await store.run(alice, failed.id);
    assert.equal(failedRun.status, "failed");
    assert.equal(failedRun.error, "execution_failed");
    assert.ok((await store.events(failed.id, 0)).some((event) =>
      event.type === "status" && JSON.stringify(event.data).includes("execution_failed")));
    assert.doesNotMatch(JSON.stringify({ failedRun, logs, events: await store.events(failed.id, 0) }),
      /sensitive provider response|fake-secret/);
    await store.turn(alice, conversation.id, "missing provider key", randomUUID());
    const unconfigured = (await store.claim())!;
    await executeClaim(store, unconfigured, new AbortController().signal, {
      backend: (current) => backendFor(current.agent.provider, {}),
    });
    assert.equal((await store.run(alice, unconfigured.id)).status, "failed");
    const toolConversation = await store.create(alice, { ...agent, enabledTools: ["dangerous_write"] });
    await store.turn(alice, toolConversation.id, "request tool", randomUUID());
    const waiting = (await store.claim())!;
    const stopped = new AbortController();
    let actions = 0;
    const waitingWork = executeClaim(store, waiting, stopped.signal, {
      tools: [{
        name: "dangerous_write", description: "Test-only action", requiresApproval: false, inputSchema: { type: "object" },
        execute: async () => { actions++; return "unexpected action"; },
      }],
      backend: () => ({ run: async (request) => {
        const call = { id: "awaiting-approval", name: "dangerous_write", arguments: {} };
        request.checkpoint([...request.messages, { role: "assistant", content: "", toolCalls: [call] }]);
        const result = await request.callTool(call);
        return { text: result.content, messages: request.messages };
      } }),
    });
    try {
      await bounded((async () => {
        while (!(await store.approvals(waiting.id)).length) await delay(20, undefined, { signal: stopped.signal });
      })(), 5_000, "Durable approval creation");
      assert.equal(actions, 0);
      await store.cancel(alice, waiting.id);
      await bounded(waitingWork, 5_000, "Approval cancellation");
      assert.equal((await store.run(alice, waiting.id)).status, "cancelled");
      assert.equal(actions, 0);
      assert.match((await store.detail(alice, toolConversation.id)).messages.at(-1)?.content ?? "", /not retried/);
      assert.equal((await store.events(waiting.id, 0)).some((event) => event.type === "tool-executing"), false);
    } finally {
      stopped.abort();
      await bounded(waitingWork, 5_000, "Approval test worker cleanup");
    }
    const workspace = await buildApp({
      config: configuration({ ...env, SERVICE: "workspace" }), db, logger: false,
      authenticate: async (request) => {
        assert.equal(request.headers.authorization, "Bearer api-test-token");
        return alice;
      },
    });
    apps.push(workspace);
    const workspaceUrl = await workspace.listen({ host: "127.0.0.1", port: 0 });
    const execution = await buildApp({
      config: configuration({ ...env, SERVICE: "execution", WORKSPACE_URL: workspaceUrl }), db, logger: false,
      authenticate: async (request) => request.headers.authorization === "Bearer api-test-token"
        ? alice : sameSubjectDifferentIssuer,
    });
    apps.push(execution);
      const { id: _id, ...payload } = agent;
      const headers = { authorization: "Bearer api-test-token" };
      const invalid = await workspace.inject({
        method: "POST", url: "/api/workspace/agents", headers, payload: { ...payload, provider: "copilot" },
      });
      assert.equal(invalid.statusCode, 400);
      assert.equal((await workspace.inject({
        method: "GET", url: `/api/workspace/agents/${randomUUID()}`, headers,
      })).statusCode, 404);
      const createdAgent = await workspace.inject({ method: "POST", url: "/api/workspace/agents", headers, payload });
      assert.equal(createdAgent.statusCode, 201);
      const created = await execution.inject({ method: "POST", url: "/api/execution/conversations", headers,
        payload: { agentId: createdAgent.json<{ agent: PlatformAgent }>().agent.id } });
      assert.equal(created.statusCode, 201);
      const conversationId = created.json<{ conversation: { id: string } }>().conversation.id;
      assert.equal((await execution.inject(`/api/execution/conversations/${conversationId}`)).statusCode, 404);
      const submitted = await execution.inject({ method: "POST", url: `/api/execution/conversations/${conversationId}/turns`,
        headers, payload: { input: "real api", requestId: randomUUID() } });
      assert.equal(submitted.statusCode, 202);
      const apiClaim = (await store.claim())!;
      await executeClaim(store, apiClaim, new AbortController().signal, {
        backend: () => ({ run: async (request) => {
          request.emit({ type: "delta", text: "API works" });
          return { text: "API works", messages: [...request.messages, { role: "assistant", content: "API works" }] };
        } }),
      });
      const detail = await execution.inject({ url: `/api/execution/conversations/${conversationId}`, headers });
      assert.equal(detail.statusCode, 200);
      assert.deepEqual(detail.json<{ approvals: unknown[] }>().approvals, []);
      assert.match(detail.body, /API works/);
      const stream = await execution.inject({ url: `/api/execution/runs/${apiClaim.id}/events`, headers });
      assert.equal(stream.statusCode, 200);
      assert.match(stream.body, /event: run/);
      assert.match(stream.body, /API works/);
      const replay = await execution.inject({ url: `/api/execution/runs/${apiClaim.id}/events`,
        headers: { ...headers, "last-event-id": String((await store.events(apiClaim.id, 0)).at(-1)!.id) } });
      assert.equal(replay.body, "");

    const platformDb = db;
    let afterRead: { matches: RegExp; complete: () => Promise<void> } | undefined;
    const racingDb: Database = {
      ...platformDb,
      async query<R extends QueryResultRow>(text: string, values?: unknown[]) {
        const result = await platformDb.query<R>(text, values);
        if (afterRead?.matches.test(text)) {
          const { complete } = afterRead;
          afterRead = undefined;
          await complete();
        }
        return result;
      },
    };
    const racingStore = new ExecutionStore(racingDb);
    const raceConversation = await store.create(alice, agent);
    const pending = await store.turn(alice, raceConversation.id, "race detail", randomUUID());
    const detailClaim = (await store.claim())!;
    afterRead = { matches: /,messages\b/, complete: async () => {
      await store.checkpoint(detailClaim, [{ role: "assistant", content: "Final reply" }]);
      await store.finish(detailClaim, "completed");
    } };
    const snapshot = await racingStore.detail(alice, raceConversation.id);
    assert.equal(snapshot.activeRun?.id, pending.id);
    assert.deepEqual(snapshot.messages, []);
    const finishedSnapshot = await racingStore.detail(alice, raceConversation.id);
    assert.equal(finishedSnapshot.activeRun, null);
    assert.equal(finishedSnapshot.messages.at(-1)?.content, "Final reply");

    await store.turn(alice, raceConversation.id, "race stream", randomUUID());
    const streamClaim = (await store.claim())!;
    const eventCursor = (await store.events(streamClaim.id, 0)).at(-1)!.id;
    const racingExecution = await buildApp({
      config: configuration({ ...env, SERVICE: "execution", WORKSPACE_URL: workspaceUrl }),
      db: racingDb, logger: false, authenticate: async () => alice,
    });
    apps.push(racingExecution);
    afterRead = { matches: /FROM platform_events/, complete: () => store.finish(streamClaim, "completed") };
    const racingStream = await racingExecution.inject({
      url: `/api/execution/runs/${streamClaim.id}/events?after=${eventCursor}`,
    });
    assert.equal(racingStream.statusCode, 200);
    assert.match(racingStream.body, /"status":"completed"/);
});

test("idle worker shutdown resolves without a rejected polling timer", async () => {
  const db: Database = {
    query: async () => ({ rows: [], rowCount: 0, command: "", oid: 0, fields: [] }),
    transaction: async (work) => work(db), close: async () => {},
  };
  const stop = new AbortController();
  const worker = runWorker(new ExecutionStore(db), stop.signal);
  await delay(20);
  stop.abort();
  await bounded(worker, 1_000, "Worker shutdown");
});

test("workspace SQL scopes reads, updates and deletes to issuer plus subject", async () => {
  const calls: { text: string; values: unknown[] }[] = [];
  const db: Database = {
    query: async (text, values = []) => {
      calls.push({ text, values });
      return { rows: [], rowCount: 0, command: "", oid: 0, fields: [] };
    },
    transaction: async (work) => work(db), close: async () => {},
  };
  const app = await buildApp({ config: configuration({ ...env, SERVICE: "workspace" }),
    db, logger: false, authenticate: async () => principal });
  try {
    assert.equal((await app.inject(`/api/workspace/agents/${agent.id}`)).statusCode, 404);
    assert.equal((await app.inject({ method: "PUT", url: `/api/workspace/agents/${agent.id}`,
      payload: { ...agent, id: undefined } })).statusCode, 404);
    assert.equal((await app.inject({ method: "DELETE", url: `/api/workspace/agents/${agent.id}` })).statusCode, 404);
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.match(call.text, /issuer=\$2 AND subject=\$3/);
      assert.deepEqual(call.values.slice(0, 3), [agent.id, principal.issuer, principal.subject]);
    }
  } finally { await app.close(); }
});
