import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { mcpToolName } from "../src/core/mcp.ts";
import { createApp } from "../src/server/app.ts";
import { conversationDetailSchema, runViewSchema } from "../src/shared/contracts.ts";
import { pluginIndexSchema, pluginManifestSchema } from "../src/shared/plugins.ts";
import { account, config, conversation, createAgent, echo, eventually, request } from "./fixtures.ts";

const id = z.object({ id: z.string().uuid() });
const packageFile = {
  format: "octopi.plugin.v1", id: "travel", version: "1.0.0", name: "Travel",
  skills: [{ id: "itinerary", name: "Itinerary", instructions: "Review the itinerary." }],
  agents: [{ id: "planner", name: "Travel planner", instructions: "Plan the trip.", skills: ["itinerary"] }],
  connections: [{ id: "records", name: "Travel records", url: "https://other.example/mcp" }],
};

test("accounts can independently install, launch, share and remove the same plugin without leaking credentials", async (t) => {
  const { app, store } = await createApp({
    config: { ...config(), pluginCatalog: [pluginManifestSchema.parse(packageFile)] },
    logger: false, backendFactory: () => ({ run: echo }),
    fetch: async () => assert.fail("Installation and export must not contact MCP."),
  });
  t.after(() => app.close());
  const alice = await account(store);
  const bob = await account(store, "bob");
  const aliceProvider = (await createAgent(app, alice.cookie)).providerId;
  const bobProvider = (await createAgent(app, bob.cookie)).providerId;
  const install = (cookie: string) => request(app, cookie, "POST", "/api/plugins", packageFile);
  const installed = await install(alice.cookie);
  assert.equal(installed.statusCode, 201, installed.body);
  const aliceId = id.parse(installed.json()).id;
  const alicePath = `/api/plugins/${aliceId}`;
  assert.equal((await install(alice.cookie)).statusCode, 409);
  const index = pluginIndexSchema.parse((await request(app, bob.cookie, "GET", "/api/plugins")).json());
  assert.equal(index.catalog[0]?.id, "travel");
  assert.deepEqual(index.installed, []);
  assert.equal((await request(app, bob.cookie, "GET", `${alicePath}/export`)).statusCode, 404);
  assert.equal((await request(app, bob.cookie, "DELETE", alicePath)).statusCode, 404);
  const bobId = id.parse((await install(bob.cookie)).json()).id;
  assert.notEqual(bobId, aliceId);
  const mcp = store.listMcp(alice.user.id)[0];
  assert.ok(mcp);
  assert.notEqual(store.listMcp(bob.user.id)[0]?.id, mcp.id);
  const endpoint = `/api/mcp/${mcp.id}`;
  assert.equal((await request(app, alice.cookie, "PUT", endpoint, {
    name: mcp.name, url: mcp.url, headers: { Authorization: "fixture-private-header" },
  })).statusCode, 200);
  assert.equal((await request(app, alice.cookie, "PUT", endpoint, { name: mcp.name, url: "https://model.example/mcp" })).statusCode, 409);
  assert.equal((await request(app, alice.cookie, "DELETE", endpoint)).statusCode, 409);
  const exported = await request(app, alice.cookie, "GET", `${alicePath}/export`);
  assert.match(exported.headers["content-disposition"] ?? "", /travel\.octopi-plugin\.json/);
  assert.deepEqual(exported.json(), pluginManifestSchema.parse(packageFile));
  assert.doesNotMatch(exported.body, /fixture-private-header/);

  const launch = `${alicePath}/conversations`;
  const input = { kind: "agent", capabilityId: "planner", providerId: aliceProvider };
  assert.equal((await request(app, bob.cookie, "POST", launch, { ...input, providerId: bobProvider })).statusCode, 404);
  assert.equal((await request(app, alice.cookie, "POST", launch, { ...input, providerId: bobProvider })).statusCode, 404);
  assert.equal((await request(app, alice.cookie, "POST", launch, { ...input, capabilityId: "missing" })).statusCode, 404);
  const response = await request(app, alice.cookie, "POST", launch, input);
  assert.equal(response.statusCode, 201, response.body);
  const chatId = id.parse(response.json()).id;
  const base = `/api/conversations/${chatId}`;
  const snapshot = store.conversation(alice.user.id, chatId);
  assert.match(snapshot.instructions, /Plan the trip\.\n\nSkill: Itinerary\nReview the itinerary\./);
  assert.equal((await request(app, alice.cookie, "PUT", `${base}/sharing`, { shared: true })).statusCode, 409);
  const run = runViewSchema.parse((await request(app, alice.cookie, "POST", `${base}/runs`, { input: "My trip" })).json());
  await eventually(() => store.getRun(alice.user.id, run.id).status === "completed" ? true : undefined);

  const dependent = await createAgent(app, alice.cookie, [mcpToolName(mcp.id, "lookup")]);
  const dependentChat = await conversation(app, alice.cookie, dependent.id);
  assert.equal((await request(app, alice.cookie, "DELETE", alicePath)).statusCode, 204);
  assert.deepEqual(store.listMcp(alice.user.id), []);
  assert.equal(store.listMcp(bob.user.id).length, 1);
  assert.equal((await request(app, alice.cookie, "POST", `${base}/runs`, { input: "New turn" })).statusCode, 409);
  assert.equal((await request(app, alice.cookie, "POST", `/api/conversations/${dependentChat}/runs`, { input: "New turn" })).statusCode, 409);
  const history = conversationDetailSchema.parse((await request(app, alice.cookie, "GET", base)).json());
  assert.equal(history.conversation.collaboration?.pluginRemoved, true);
  assert.equal(history.messages.at(-1)?.content, "Reply to: My trip");
  assert.equal((await install(alice.cookie)).statusCode, 201);
  assert.equal((await request(app, alice.cookie, "POST", `${base}/runs`, { input: "New turn" })).statusCode, 409);
});

test("plugin manifests reject executable overrides, credentials, unresolved skills and unapproved connections atomically", async (t) => {
  const { app, store } = await createApp({ config: config(), logger: false });
  t.after(() => app.close());
  const alice = await account(store);
  for (const invalid of [
    { ...packageFile, script: "node plugin.js" },
    { ...packageFile, connections: [{ ...packageFile.connections[0], headers: { Authorization: "secret" } }] },
    { ...packageFile, agents: [{ ...packageFile.agents[0], skills: ["missing"] }] },
    { ...packageFile, connections: [...packageFile.connections, { id: "deny", name: "Blocked", url: "https://not-allowed.example" }] },
    { ...packageFile, tools: ["unconfigured_tool"] },
  ]) {
    assert.equal((await request(app, alice.cookie, "POST", "/api/plugins", invalid)).statusCode, 400);
  }
  assert.deepEqual(store.listMcp(alice.user.id), []);
  assert.deepEqual(pluginIndexSchema.parse((await request(app, alice.cookie, "GET", "/api/plugins")).json()).installed, []);
  assert.equal((await request(app, "", "GET", "/api/plugins")).statusCode, 401);
});

test("removing a single-skill package cancels its pending turn and prevents new chats", async (t) => {
  const { app, store } = await createApp({
    config: config(), logger: false, backendFactory: () => ({ run: async ({ signal }) => {
      await new Promise((_, reject) => {
        signal.throwIfAborted();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      throw new Error("Expected cancellation.");
    } }),
  });
  t.after(() => app.close());
  const alice = await account(store);
  const { providerId } = await createAgent(app, alice.cookie);
  const installed = id.parse((await request(app, alice.cookie, "POST", "/api/plugins", {
    format: packageFile.format, id: "itinerary", version: "1.0.0", name: "Itinerary", skills: packageFile.skills,
  })).json());
  const route = `/api/plugins/${installed.id}`;
  const payload = { kind: "skill", capabilityId: "itinerary", providerId };
  const chat = id.parse((await request(app, alice.cookie, "POST", `${route}/conversations`, payload)).json());
  assert.equal(store.conversation(alice.user.id, chat.id).instructions, "Review the itinerary.");
  const run = runViewSchema.parse((await request(app, alice.cookie, "POST", `/api/conversations/${chat.id}/runs`, { input: "Wait" })).json());
  assert.equal((await request(app, alice.cookie, "DELETE", route)).statusCode, 204);
  await eventually(() => store.getRun(alice.user.id, run.id).status === "cancelled" ? true : undefined);
  assert.equal((await request(app, alice.cookie, "POST", `${route}/conversations`, payload)).statusCode, 404);
});
