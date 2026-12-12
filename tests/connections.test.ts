import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { createApp } from "../src/server/app.ts";
import { Connections } from "../src/server/connections.ts";
import { HttpError, providerFailure } from "../src/server/errors.ts";
import { Store } from "../src/server/store.ts";
import type { AgentBackend } from "../src/core/types.ts";
import { connectionCheckSchema, modelCatalogSchema } from "../src/shared/contracts.ts";
import { account, config, createAgent, echo, eventually, openaiChunk, openaiStream, request } from "./fixtures.ts";

test("provider diagnostics classify recoverable failures without exposing provider bodies or credentials", () => {
  for (const [status, code] of [
    [401, "PROVIDER_AUTH_FAILED"], [403, "PROVIDER_ACCESS_DENIED"], [404, "MODEL_OR_ENDPOINT_NOT_FOUND"],
    [429, "PROVIDER_RATE_LIMITED"], [405, "PROVIDER_UNSUPPORTED"], [501, "PROVIDER_UNSUPPORTED"], [500, "PROVIDER_REQUEST_FAILED"],
  ] as const) {
    const result = providerFailure(Object.assign(new Error("Never expose this upstream body"), { status }));
    assert.equal(result.code, code);
    assert.doesNotMatch(result.message, /upstream body/);
  }
  assert.equal(providerFailure(new DOMException("Fixture cancellation", "AbortError")).code, "PROVIDER_TIMEOUT");
  assert.equal(providerFailure(new Error("Copilot executable not found")).code, "COPILOT_RUNTIME_UNAVAILABLE");
  assert.equal(providerFailure("non-error").code, "PROVIDER_REQUEST_FAILED");
  assert.equal(providerFailure(Object.assign(new Error("Invalid status"), { status: "401" })).code, "PROVIDER_REQUEST_FAILED");
  assert.equal(providerFailure(Object.assign(new Error("No status"), { status: 0 })).code, "PROVIDER_REQUEST_FAILED");
  const redacted = providerFailure(Object.assign(new Error("Sensitive upstream detail"), { status: 401 }), ["credential", ""]);
  assert.match(redacted.message, /\[redacted\]/);
  assert.doesNotMatch(redacted.message, /credential/);
});

test("connection validation rejects missing credentials, disallowed endpoints, empty replies, and oversized output", async (t) => {
  const settings = config(), store = new Store(":memory:", settings.encryptionKey);
  let backend: AgentBackend = { run: echo };
  let factoryFailure: Error | undefined;
  const connections = new Connections(store, () => { if (factoryFailure) throw factoryFailure; return backend; }, settings.allowedOrigins);
  t.after(async () => { await connections.close(); store.close(); });
  const { user } = await account(store);
  const input = {
    name: "Fixture diagnostics", kind: "byok" as const, protocol: "openai" as const,
    baseUrl: "https://model.example/v1", defaultModel: "fixture-model", apiKey: "fixture-key",
  };
  const id = store.saveProvider(user.id, { ...input, apiKey: null });
  await assert.rejects(connections.test(user.id, id, "fixture-model"), (error: unknown) =>
    error instanceof HttpError && error.code === "CREDENTIAL_REQUIRED");
  store.saveProvider(user.id, { ...input, baseUrl: "https://blocked.example/v1" }, id);
  await assert.rejects(connections.models(user.id, id), (error: unknown) =>
    error instanceof HttpError && error.code === "ENDPOINT_NOT_ALLOWED");
  store.saveProvider(user.id, input, id);
  factoryFailure = new HttpError(403, "Fixture factory failure");
  await assert.rejects(connections.models(user.id, id), (error: unknown) => error instanceof HttpError && error.statusCode === 403);
  factoryFailure = new Error("Copilot runtime unavailable");
  await assert.rejects(connections.models(user.id, id), /Copilot runtime could not start/);
  factoryFailure = undefined;
  backend = { run: async (request) => ({ text: "  ", messages: request.messages }) };
  await assert.rejects(connections.test(user.id, id, "fixture-model"), /could not complete/);
  backend = { run: async () => { throw new HttpError(429, "Local budget exhausted"); } };
  await assert.rejects(connections.test(user.id, id, "fixture-model"), (error: unknown) =>
    error instanceof HttpError && error.code === "CONNECTION_TEST_FAILED" && error.statusCode === 429);
  backend = { run: async (request) => {
    request.emit({ type: "usage", usage: { inputTokens: 1, outputTokens: 1 } });
    request.emit({ type: "delta", text: "x".repeat(1_025) });
    return { text: "x".repeat(1_025), messages: request.messages };
  } };
  await assert.rejects(connections.test(user.id, id, "fixture-model"), /could not complete/);
  assert.equal(store.getConnectionCheck(user.id, id, "fixture-model")?.status, "failed");
  assert.equal(connections.active.size, 0); assert.equal(connections.pending.size, 0);
});

test("model catalogs enforce bounds and report unsupported operations, including native connections", async (t) => {
  const settings = config(), store = new Store(":memory:", settings.encryptionKey);
  let backend: AgentBackend = { run: echo, listModels: async () => [] };
  const connections = new Connections(store, () => backend, settings.allowedOrigins);
  t.after(async () => { await connections.close(); store.close(); });
  const { user } = await account(store);
  const id = store.saveProvider(user.id, {
    name: "Native fixture", kind: "copilot", protocol: "copilot", baseUrl: "", defaultModel: "fixture-model", apiKey: "fixture-token",
  });
  assert.deepEqual(await connections.models(user.id, id), { models: [] });
  backend = { run: echo, listModels: async () => Array.from({ length: 1_001 }, () => ({ id: "fixture", label: "Fixture" })) };
  await assert.rejects(connections.models(user.id, id), (error: unknown) => error instanceof HttpError && error.statusCode === 502);
  for (const status of [404, 405]) {
    backend = { run: echo, listModels: async () => { throw Object.assign(new Error("Fixture catalog unsupported"), { status }); } };
    await assert.rejects(connections.models(user.id, id), (error: unknown) =>
      error instanceof HttpError && error.statusCode === 501 && error.code === "MODEL_DISCOVERY_UNSUPPORTED");
  }
});

test("overlapping connection tests are rejected and shutdown aborts and drains pending checks", async (t) => {
  const settings = config(), store = new Store(":memory:", settings.encryptionKey);
  let started = false;
  const connections = new Connections(store, () => ({ run: async (input) => {
    started = true;
    await new Promise<void>((_resolve, reject) => {
      input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true });
    });
    return { text: "Not reached", messages: input.messages };
  } }), settings.allowedOrigins);
  t.after(async () => { await connections.close(); store.close(); });
  const { user } = await account(store);
  const id = store.saveProvider(user.id, {
    name: "Fixture", kind: "byok", protocol: "openai", baseUrl: "https://model.example/v1", defaultModel: "fixture-model", apiKey: "fixture-key",
  });
  const pending = connections.test(user.id, id, "fixture-model");
  const rejection = assert.rejects(pending, /could not complete/);
  await eventually(() => started ? true : undefined);
  await assert.rejects(connections.test(user.id, id, "fixture-model"), /already running/);
  await connections.close(); await rejection;
  assert.equal(connections.pending.size, 0); assert.equal(connections.controllers.size, 0);
});

test("catalog discovery is not inference verification and a billable test requires explicit consent", async (t) => {
  let inferences = 0;
  const { app, store } = await createApp({
    config: config(), logger: false,
    fetch: async (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/models")) return new Response(JSON.stringify({
        object: "list", data: [{ id: "fixture-model", object: "model", created: 1, owned_by: "fixture" }],
      }), { headers: { "content-type": "application/json" } });
      inferences++;
      const body = z.object({ model: z.string(), tools: z.unknown().optional() }).parse(JSON.parse(String(init?.body)));
      assert.equal(body.model, "fixture-model");
      assert.equal(body.tools, undefined);
      return openaiStream([openaiChunk({ content: "Connection confirmed." }, "stop")]);
    },
  });
  t.after(() => app.close());
  const alice = await account(store);
  const bob = await account(store, "bob");
  const { providerId } = await createAgent(app, alice.cookie);
  const catalog = await request(app, alice.cookie, "GET", `/api/providers/${providerId}/models`);
  assert.equal(catalog.statusCode, 200, catalog.body);
  assert.equal(modelCatalogSchema.parse(catalog.json()).models[0]?.id, "fixture-model");
  assert.equal(store.getConnectionCheck(alice.user.id, providerId, "fixture-model"), null);
  assert.equal(inferences, 0);
  assert.equal((await request(app, alice.cookie, "POST", `/api/providers/${providerId}/test`, { model: "fixture-model" })).statusCode, 400);
  assert.equal(inferences, 0);
  assert.equal((await request(app, bob.cookie, "POST", `/api/providers/${providerId}/test`, { allowBillableTest: true })).statusCode, 404);
  const checked = await request(app, alice.cookie, "POST", `/api/providers/${providerId}/test`, { allowBillableTest: true });
  assert.equal(checked.statusCode, 200, checked.body);
  assert.equal(connectionCheckSchema.parse(checked.json()).status, "verified");
  assert.equal(inferences, 1);
  const provider = store.getProvider(alice.user.id, providerId);
  assert.equal(store.listProviders(alice.user.id)[0]?.verification?.status, "verified");
  store.saveProvider(alice.user.id, { ...provider, apiKey: "replacement-fixture-key" }, providerId);
  assert.equal(store.getConnectionCheck(alice.user.id, providerId, "fixture-model"), null);
});

test("failed provider authentication does not sign out the Octopi user or leak the provider's error body", async (t) => {
  const secret = "fixture-key-not-a-real-credential";
  const { app, store } = await createApp({
    config: config(), logger: false,
    fetch: async () => new Response(JSON.stringify({ error: { message: `Rejected secret: ${secret}`, type: "authentication_error" } }), {
      status: 401, headers: { "content-type": "application/json" },
    }),
  });
  t.after(() => app.close());
  const alice = await account(store);
  const { providerId } = await createAgent(app, alice.cookie);
  const response = await request(app, alice.cookie, "POST", `/api/providers/${providerId}/test`, { allowBillableTest: true });
  assert.equal(response.statusCode, 502);
  assert.equal(z.object({ code: z.string() }).parse(response.json()).code, "PROVIDER_AUTH_FAILED");
  assert.ok(!response.body.includes(secret));
  assert.equal(store.listProviders(alice.user.id)[0]?.verification?.status, "failed");
  assert.equal((await request(app, alice.cookie, "GET", "/api/auth/me")).statusCode, 200);
});

test("unsupported catalogs are explicit and a changed connection cannot acquire a stale verified badge", async (t) => {
  let finish: (() => void) | undefined;
  const { app, store } = await createApp({
    config: config(), logger: false,
    backendFactory: () => ({ run: async (input) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return { text: "Acknowledged.", messages: [...input.messages, { role: "assistant", content: "Acknowledged." }] };
    } }),
  });
  t.after(async () => { finish?.(); await app.close(); });
  const alice = await account(store);
  const { providerId } = await createAgent(app, alice.cookie);
  const catalog = await request(app, alice.cookie, "GET", `/api/providers/${providerId}/models`);
  assert.equal(catalog.statusCode, 501);
  assert.match(catalog.body, /MODEL_DISCOVERY_UNSUPPORTED/);
  const pending = request(app, alice.cookie, "POST", `/api/providers/${providerId}/test`, { allowBillableTest: true });
  const responsePromise = pending.then((response) => response);
  const deadline = Date.now() + 2_000;
  while (!finish && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(finish);
  const provider = store.getProvider(alice.user.id, providerId);
  store.saveProvider(alice.user.id, { ...provider, name: "Changed while checking", apiKey: "new-fixture-key" }, providerId);
  finish();
  assert.equal((await responsePromise).statusCode, 409);
  assert.equal(store.listProviders(alice.user.id)[0]?.verification, null);
});
