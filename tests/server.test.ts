import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { z } from "zod";
import { createApp } from "../src/server/app.ts";
import { runToolLoop } from "../src/core/providers/loop.ts";
import type { BackendRequest, Tool } from "../src/core/types.ts";
import {
  conversationDetailSchema, preferencesSchema, providerViewSchema, runViewSchema,
} from "../src/shared/contracts.ts";
import { account, agent, config, conversation, createAgent, echo, eventually, origin, password, request } from "./fixtures.ts";

for (const publicOrigin of ["http://localhost:3000", "http://127.0.0.1:3000"]) {
  test(`local sign-in accepts both loopback addresses with public origin ${publicOrigin}`, async (t) => {
    const settings = { ...config(), publicOrigin };
    const { app, store } = await createApp({ config: settings, logger: false });
    t.after(() => app.close());
    const alice = await account(store);
    for (const requestOrigin of ["http://localhost:3000", "http://127.0.0.1:3000"]) {
      const login = await app.inject({
        method: "POST", url: "/api/auth/login",
        headers: { origin: requestOrigin, host: new URL(requestOrigin).host },
        payload: { username: alice.user.username, password },
      });
      assert.equal(login.statusCode, 200, login.body);
      const header = login.headers["set-cookie"];
      const sessionCookie = Array.isArray(header) ? header[0] : header;
      assert.ok(sessionCookie);
      const cookie = sessionCookie.split(";")[0];
      assert.ok(cookie);
      const preferences = await app.inject({
        method: "PUT", url: "/api/preferences",
        headers: { cookie, origin: requestOrigin, host: new URL(requestOrigin).host },
        payload: { theme: "light", defaultAgentId: null },
      });
      assert.equal(preferences.statusCode, 200, preferences.body);
      const logout = await app.inject({
        method: "POST", url: "/api/auth/logout", headers: { cookie, origin: requestOrigin },
      });
      assert.equal(logout.statusCode, 204);
    }
    for (const requestOrigin of [
      "http://localhost:3001", "http://127.0.0.1:3001", "https://127.0.0.1:3000",
      "http://localhost.evil.example:3000", "http://127.0.0.1.evil.example:3000",
    ]) {
      const rejected = await app.inject({
        method: "POST", url: "/api/auth/login", headers: { origin: requestOrigin },
        payload: { username: alice.user.username, password },
      });
      assert.equal(rejected.statusCode, 403, requestOrigin);
    }
  });
}

for (const production of [false, true]) {
  test(production ? "production loopback sign-in requires the exact configured origin" :
    "non-local development origins do not gain loopback aliases", async (t) => {
    const settings = {
      ...config(), publicOrigin: production ? "https://localhost:3000" : "https://workspace.example", production,
    };
    const { app, store } = await createApp({ config: settings, logger: false });
    t.after(() => app.close());
    const alice = await account(store);
    const login = await app.inject({
      method: "POST", url: "/api/auth/login", headers: { origin: settings.publicOrigin },
      payload: { username: alice.user.username, password },
    });
    assert.equal(login.statusCode, 200, login.body);
    for (const requestOrigin of ["http://localhost:3000", "http://127.0.0.1:3000", "https://127.0.0.1:3000"]) {
      const rejected = await app.inject({
        method: "POST", url: "/api/auth/login", headers: { origin: requestOrigin },
        payload: { username: alice.user.username, password },
      });
      assert.equal(rejected.statusCode, 403, requestOrigin);
    }
    if (production) {
      for (const requestOrigin of ["http://localhost:5173", "http://127.0.0.1:5173"]) {
        const rejected = await app.inject({
          method: "POST", url: "/api/auth/login", headers: { origin: requestOrigin },
          payload: { username: alice.user.username, password },
        });
        assert.equal(rejected.statusCode, 403, requestOrigin);
      }
    }
  });
}

test("authentication, CSRF checks, encrypted credentials, and ownership boundaries hold together", async (t) => {
  const { app, store } = await createApp({ config: config(), logger: false, backendFactory: () => ({ run: echo }) });
  t.after(() => app.close());
  const alice = await account(store);
  const bob = await account(store, "bob");
  assert.equal((await app.inject("/api/providers")).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/providers", headers: { cookie: alice.cookie }, payload: {} })).statusCode, 403);
  const created = await createAgent(app, alice.cookie);
  const view = z.object({ providers: z.array(providerViewSchema) }).parse(
    (await request(app, alice.cookie, "GET", "/api/providers")).json(),
  );
  assert.equal(view.providers[0]?.hasKey, true);
  assert.ok(!JSON.stringify(view).includes("fixture-key-not-a-real-credential"));
  const stored = JSON.stringify(store.db.prepare("SELECT secret FROM resources WHERE id=?").get(created.providerId));
  assert.ok(!stored.includes("fixture-key-not-a-real-credential"));
  assert.equal((await request(app, bob.cookie, "GET", `/api/agents/${created.id}/export`)).statusCode, 404);
  assert.equal((await request(app, bob.cookie, "PUT", `/api/agents/${created.id}`, { ...agent, providerId: created.providerId })).statusCode, 404);
  const exported = await request(app, alice.cookie, "GET", `/api/agents/${created.id}/export`);
  assert.equal(exported.statusCode, 200);
  assert.ok(!exported.body.includes(created.providerId));
  assert.ok(!exported.body.includes("fixture-key-not-a-real-credential"));
});

test("custom origins are operator-controlled and saved credentials are not silently moved to another host", async (t) => {
  const { app, store } = await createApp({ config: config(), logger: false });
  t.after(() => app.close());
  const alice = await account(store);
  const created = await createAgent(app, alice.cookie);
  const provider = {
    name: "Custom model", kind: "muse", protocol: "openai", defaultModel: agent.model,
    baseUrl: "https://not-allowed.example/v1", apiKey: "fixture-new-key",
  };
  assert.equal((await request(app, alice.cookie, "POST", "/api/providers", provider)).statusCode, 400);
  assert.equal((await request(app, alice.cookie, "POST", "/api/providers", {
    ...provider, baseUrl: "https://embedded:secret@model.example/v1",
  })).statusCode, 400);
  const { apiKey: _key, ...withoutKey } = { ...provider, baseUrl: "https://other.example/v1" };
  assert.equal((await request(app, alice.cookie, "PUT", `/api/providers/${created.providerId}`, withoutKey)).statusCode, 400);
  assert.equal(store.getProvider(alice.user.id, created.providerId).baseUrl, "https://model.example/v1");
  assert.equal((await request(app, alice.cookie, "PUT", `/api/providers/${created.providerId}`, { ...withoutKey, apiKey: "replacement-key" })).statusCode, 200);
  assert.equal(store.getProvider(alice.user.id, created.providerId).apiKey, "replacement-key");
});

test("streamed events replay by cursor and the same conversation survives a new server and device session", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "octopi-persistence-"));
  const settings = config(join(directory, "test.sqlite"));
  let contextSize = 0;
  const backend = () => ({ run: (input: BackendRequest) => { contextSize = input.messages.length; return echo(input); } });
  const first = await createApp({ config: settings, logger: false, backendFactory: backend });
  let second: Awaited<ReturnType<typeof createApp>> | undefined;
  t.after(async () => { await first.app.close(); await second?.app.close(); await rm(directory, { recursive: true, force: true }); });
  const alice = await account(first.store);
  const created = await createAgent(first.app, alice.cookie);
  const id = await conversation(first.app, alice.cookie, created.id);
  const start = await request(first.app, alice.cookie, "POST", `/api/conversations/${id}/runs`, { input: "Remember the first device" });
  assert.equal(start.statusCode, 202);
  const run = runViewSchema.parse(start.json());
  await eventually(() => first.store.getRun(alice.user.id, run.id).status === "completed" ? true : undefined);
  const stream = await first.app.inject({
    method: "GET", url: `/api/runs/${run.id}/events`,
    headers: { cookie: alice.cookie, "last-event-id": "1" },
  });
  assert.equal(stream.statusCode, 200);
  assert.match(String(stream.headers["content-type"]), /text\/event-stream/);
  assert.ok(!stream.body.includes('"type":"started"'));
  assert.match(stream.body, /Remember the first device/);
  assert.match(stream.body, /"type":"completed"/);
  await first.app.close();
  second = await createApp({ config: settings, logger: false, backendFactory: backend });
  const anotherDevice = second.store.createSession(alice.user.id, "Another device");
  const cookie = `octopi_session=${anotherDevice.token}`;
  const detail = conversationDetailSchema.parse((await request(second.app, cookie, "GET", `/api/conversations/${id}`)).json());
  assert.equal(detail.messages.length, 2);
  assert.match(detail.messages[1]?.content ?? "", /Remember the first device/);
  const next = await request(second.app, cookie, "POST", `/api/conversations/${id}/runs`, { input: "Now on my phone" });
  const nextRun = runViewSchema.parse(next.json());
  const current = second;
  await eventually(() => current.store.getRun(alice.user.id, nextRun.id).status === "completed" ? true : undefined);
  assert.equal(contextSize, 3);
});

for (const approved of [true, false]) {
  test(`server approvals ${approved ? "permit exactly the approved call" : "deny tool execution"} and are owner-scoped`, async (t) => {
    let executions = 0;
    const tool: Tool = {
      name: "private_lookup", description: "Read a private fact", inputSchema: { type: "object" }, requiresApproval: true,
      execute: async () => { executions++; return "private fact"; },
    };
    const { app, store } = await createApp({
      config: config(), logger: false, tools: [tool],
      backendFactory: () => ({ run: (input) => {
        let turn = 0;
        return runToolLoop(input, async (_messages, emit) => {
          if (++turn === 1) return [{ id: "call-1", name: tool.name, arguments: { query: "fact" } }];
          emit("Finished processing the tool result."); return [];
        });
      } }),
    });
    t.after(() => app.close());
    const alice = await account(store);
    const bob = await account(store, "bob");
    const created = await createAgent(app, alice.cookie, [tool.name]);
    const id = await conversation(app, alice.cookie, created.id);
    const started = runViewSchema.parse((await request(app, alice.cookie, "POST", `/api/conversations/${id}/runs`, { input: "Look up a fact" })).json());
    const approval = await eventually(() => [...store.events(started.id)].map((item) => item.event)
      .find((event) => event.type === "approval-required"));
    assert.equal(executions, 0);
    assert.equal(approval.type, "approval-required");
    if (approval.type !== "approval-required") throw new Error("Missing approval event.");
    const endpoint = `/api/runs/${started.id}/approvals/${approval.approvalId}`;
    assert.equal((await request(app, bob.cookie, "POST", endpoint, { approved: true })).statusCode, 404);
    assert.equal((await request(app, alice.cookie, "POST", endpoint, { approved })).statusCode, 204);
    await eventually(() => store.getRun(alice.user.id, started.id).status === "completed" ? true : undefined);
    assert.equal(executions, approved ? 1 : 0);
    assert.equal((await request(app, alice.cookie, "POST", endpoint, { approved: true })).statusCode, 409);
    const result = store.events(started.id).find((event) => event.event.type === "tool-end")?.event;
    assert.ok(result?.type === "tool-end" && result.result.isError === !approved);
  });
}

test("approval expiration and cancellation never execute pending tools", async (t) => {
  let executions = 0;
  const tool: Tool = {
    name: "lookup", description: "Read a fact", inputSchema: { type: "object" }, requiresApproval: true,
    execute: async () => { executions++; return "fact"; },
  };
  const { app, store } = await createApp({
    config: config(), logger: false, tools: [tool], approvalTimeout: 250,
    backendFactory: () => ({ run: (input) => {
      let turn = 0;
      return runToolLoop(input, async (_messages, emit) => {
        if (++turn === 1) return [{ id: "call-1", name: "lookup", arguments: {} }];
        emit("The tool did not run."); return [];
      });
    } }),
  });
  t.after(() => app.close());
  const alice = await account(store);
  const created = await createAgent(app, alice.cookie, [tool.name]);
  const id = await conversation(app, alice.cookie, created.id);
  const started = runViewSchema.parse((await request(app, alice.cookie, "POST", `/api/conversations/${id}/runs`, { input: "Look up a fact" })).json());
  await eventually(() => store.getRun(alice.user.id, started.id).status === "completed" ? true : undefined);
  assert.equal(executions, 0);
  assert.ok(store.events(started.id).some((entry) => entry.event.type === "approval-resolved" && !entry.event.approved));
  const next = runViewSchema.parse((await request(app, alice.cookie, "POST", `/api/conversations/${id}/runs`, { input: "Try a new turn" })).json());
  await eventually(() => store.events(next.id).some((entry) => entry.event.type === "approval-required") ? true : undefined);
  assert.equal((await request(app, alice.cookie, "POST", `/api/runs/${next.id}/cancel`)).statusCode, 204);
  await eventually(() => store.getRun(alice.user.id, next.id).status === "cancelled" ? true : undefined);
  assert.equal(executions, 0);
});

test("concurrent users do not interfere and a conversation cannot start two active runs", async (t) => {
  const releases: (() => void)[] = [];
  const { app, store } = await createApp({
    config: config(), logger: false,
    backendFactory: () => ({ run: async (input) => {
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(input.signal.reason);
        input.signal.addEventListener("abort", abort, { once: true });
        releases.push(() => { input.signal.removeEventListener("abort", abort); resolve(); });
      });
      return echo(input);
    } }),
  });
  t.after(() => app.close());
  const alice = await account(store);
  const bob = await account(store, "bob");
  const a = await createAgent(app, alice.cookie);
  const b = await createAgent(app, bob.cookie);
  const firstId = await conversation(app, alice.cookie, a.id);
  const secondId = await conversation(app, bob.cookie, b.id);
  assert.equal((await request(app, alice.cookie, "POST", `/api/conversations/${firstId}/runs`, { input: "First" })).statusCode, 202);
  assert.equal((await request(app, alice.cookie, "POST", `/api/conversations/${firstId}/runs`, { input: "Duplicate" })).statusCode, 409);
  assert.equal((await request(app, bob.cookie, "POST", `/api/conversations/${secondId}/runs`, { input: "Independent" })).statusCode, 202);
  for (const release of releases) release();
  await eventually(() => store.conversationDetail(alice.user.id, firstId).activeRun === null ? true : undefined);
  await eventually(() => store.conversationDetail(bob.user.id, secondId).activeRun === null ? true : undefined);
});

test("password changes revoke other device sessions and preferences cannot reference another user's agent", async (t) => {
  const { app, store } = await createApp({ config: config(), logger: false });
  t.after(() => app.close());
  const alice = await account(store);
  const bob = await account(store, "bob");
  const otherSession = store.createSession(alice.user.id, "Phone");
  const b = await createAgent(app, bob.cookie);
  assert.equal((await request(app, alice.cookie, "PUT", "/api/preferences", { theme: "light", defaultAgentId: b.id })).statusCode, 404);
  const saved = await request(app, alice.cookie, "PUT", "/api/preferences", { theme: "light", defaultAgentId: null });
  assert.deepEqual(preferencesSchema.parse(saved.json()), { theme: "light", defaultAgentId: null });
  const changed = await request(app, alice.cookie, "POST", "/api/account/password", { currentPassword: password, newPassword: `${password}updated` });
  assert.equal(changed.statusCode, 204);
  assert.equal((await request(app, `octopi_session=${otherSession.token}`, "GET", "/api/auth/me")).statusCode, 401);
  assert.equal((await request(app, alice.cookie, "GET", "/api/auth/me")).statusCode, 200);
  const login = await app.inject({
    method: "POST", url: "/api/auth/login", headers: { origin },
    payload: { username: alice.user.username, password: `${password}updated` },
  });
  assert.equal(login.statusCode, 200);
  const cookies = String(login.headers["set-cookie"]);
  assert.match(cookies, /HttpOnly/);
  assert.match(cookies, /SameSite=Strict/i);
});

test("run failures preserve partial text and redact provider credentials from persisted errors", async (t) => {
  const { app, store } = await createApp({
    config: config(), logger: false,
    backendFactory: (provider) => ({ run: async (input) => {
      input.emit({ type: "delta", text: "A partial answer" });
      throw new Error(`Upstream rejected ${provider.apiKey}`);
    } }),
  });
  t.after(() => app.close());
  const alice = await account(store);
  const created = await createAgent(app, alice.cookie);
  const id = await conversation(app, alice.cookie, created.id);
  const run = runViewSchema.parse((await request(app, alice.cookie, "POST", `/api/conversations/${id}/runs`, { input: "Hello" })).json());
  await eventually(() => store.getRun(alice.user.id, run.id).status === "failed" ? true : undefined);
  const detail = store.conversationDetail(alice.user.id, id);
  assert.equal(detail.messages[1]?.content, "A partial answer");
  assert.match(detail.messages[1]?.error ?? "", /\[redacted\]/);
  assert.ok(!JSON.stringify(store.events(run.id)).includes("fixture-key-not-a-real-credential"));
});

test("restart recovery preserves recorded effects, marks unrecorded tool results unknown, and does not replay work", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "octopi-recovery-"));
  const settings = config(join(directory, "test.sqlite"));
  const first = await createApp({ config: settings, logger: false });
  let second: Awaited<ReturnType<typeof createApp>> | undefined;
  t.after(async () => { await first.app.close(); await second?.app.close(); await rm(directory, { recursive: true, force: true }); });
  const alice = await account(first.store);
  const created = await createAgent(first.app, alice.cookie);
  const id = await conversation(first.app, alice.cookie, created.id);
  const run = first.store.beginRun(alice.user.id, id, "Make two changes");
  first.store.checkpoint(run.id, [
    { role: "user", content: "Make two changes" },
    { role: "assistant", content: "", toolCalls: [
      { id: "done", name: "change", arguments: {} }, { id: "unknown", name: "change", arguments: {} },
    ] },
    { role: "tool", toolCallId: "done", isError: false, content: "The first change was applied." },
  ]);
  await first.app.close();
  second = await createApp({ config: settings, logger: false });
  assert.equal(second.store.getRun(alice.user.id, run.id).status, "failed");
  assert.match(second.store.conversationDetail(alice.user.id, id).messages[1]?.error ?? "", /not replayed/);
  const history = second.store.history(id);
  assert.ok(history.some((message) => message.role === "tool" && message.toolCallId === "done" && !message.isError));
  assert.ok(history.some((message) => message.role === "tool" && message.toolCallId === "unknown" && message.isError && /unknown/.test(message.content)));
  assert.equal(second.runs.tasks.size, 0);
});
