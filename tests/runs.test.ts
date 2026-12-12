import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/server/app.ts";
import { runToolLoop } from "../src/core/providers/loop.ts";
import { runTraceSchema, runViewSchema } from "../src/shared/contracts.ts";
import { account, config, conversation, createAgent, eventually, request } from "./fixtures.ts";

test("a non-streaming custom backend's final reply is persisted as the conversation result", async (t) => {
  const { app, store } = await createApp({
    config: config(), logger: false,
    backendFactory: () => ({ run: async (input) => ({
      text: "A final non-streamed response.",
      messages: [...input.messages, { role: "assistant", content: "A final non-streamed response." }],
    }) }),
  });
  t.after(() => app.close());
  const alice = await account(store);
  const agent = await createAgent(app, alice.cookie);
  const id = await conversation(app, alice.cookie, agent.id);
  const run = runViewSchema.parse((await request(app, alice.cookie, "POST", `/api/conversations/${id}/runs`, { input: "Hello" })).json());
  await eventually(() => store.getRun(alice.user.id, run.id).status === "completed" ? true : undefined);
  assert.equal(store.conversationDetail(alice.user.id, id).messages.at(-1)?.content, "A final non-streamed response.");
});

test("historical run inspection preserves usage, timings, approval actors, and owner boundaries", async (t) => {
  const { app, store } = await createApp({
    config: config(), logger: false,
    tools: [{ name: "lookup", description: "Fixture lookup", inputSchema: { type: "object" }, requiresApproval: true, execute: async () => "Fixture result" }],
    backendFactory: () => ({ run: (input) => {
      let step = 0;
      return runToolLoop(input, async (_messages, emit) => {
        input.emit({ type: "usage", usage: { inputTokens: 10, outputTokens: 3 } });
        if (++step === 1) return [{ id: "fixture-tool", name: "lookup", arguments: { query: "fixture" } }];
        emit("The tool completed."); return [];
      });
    } }),
  });
  t.after(() => app.close());
  const alice = await account(store), bob = await account(store, "bob");
  const agent = await createAgent(app, alice.cookie, ["lookup"]);
  const id = await conversation(app, alice.cookie, agent.id);
  const run = runViewSchema.parse((await request(app, alice.cookie, "POST", `/api/conversations/${id}/runs`, { input: "Read a note" })).json());
  const approval = await eventually(() => store.events(run.id).map((item) => item.event).find((event) => event.type === "approval-required"));
  if (approval.type !== "approval-required") throw new Error("Missing approval.");
  await request(app, alice.cookie, "POST", `/api/runs/${run.id}/approvals/${approval.approvalId}`, { approved: true });
  await eventually(() => store.getRun(alice.user.id, run.id).status === "completed" ? true : undefined);
  const response = await request(app, alice.cookie, "GET", `/api/runs/${run.id}/trace`);
  assert.equal(response.statusCode, 200);
  const trace = runTraceSchema.parse(response.json());
  assert.equal(trace.run.inputTokens, 20);
  assert.equal(trace.run.outputTokens, 6);
  assert.equal(trace.run.usageReports, 2);
  assert.ok(trace.run.startedAt !== null && trace.run.finishedAt !== null && trace.run.finishedAt >= trace.run.startedAt);
  assert.ok(trace.run.firstTokenAt !== null);
  assert.ok(trace.events.every((item) => item.createdAt !== null && item.event.type !== "delta"));
  assert.ok(trace.events.some((item) => item.event.type === "approval-resolved" && item.event.actor === "alice"));
  assert.ok(trace.events.some((item) => item.event.type === "tool-end"));
  assert.equal((await request(app, bob.cookie, "GET", `/api/runs/${run.id}/trace`)).statusCode, 404);
  assert.equal((await request(app, bob.cookie, "GET", `/api/conversations/${id}/runs`)).statusCode, 404);
});

test("trace history paginates without duplicating events and absent usage stays unknown", async (t) => {
  const { app, store } = await createApp({
    config: config(), logger: false,
    backendFactory: () => ({ run: async (input) => {
      for (let index = 0; index < 105; index++) input.emit({
        type: "tool-start", call: { id: `trace-${index}`, name: "illustrative-tool", arguments: {} }, displayName: "Fixture trace",
      });
      input.emit({ type: "delta", text: "Completed." });
      return { text: "Completed.", messages: [...input.messages, { role: "assistant", content: "Completed." }] };
    } }),
  });
  t.after(() => app.close());
  const alice = await account(store);
  const agent = await createAgent(app, alice.cookie);
  const id = await conversation(app, alice.cookie, agent.id);
  const run = runViewSchema.parse((await request(app, alice.cookie, "POST", `/api/conversations/${id}/runs`, { input: "Trace fixture" })).json());
  await eventually(() => store.getRun(alice.user.id, run.id).status === "completed" ? true : undefined);
  const first = runTraceSchema.parse((await request(app, alice.cookie, "GET", `/api/runs/${run.id}/trace`)).json());
  assert.equal(first.events.length, 100);
  assert.ok(first.nextCursor !== null);
  const second = runTraceSchema.parse((await request(app, alice.cookie, "GET", `/api/runs/${run.id}/trace?after=${first.nextCursor}`)).json());
  assert.equal(second.nextCursor, null);
  const ids = [...first.events, ...second.events].map((item) => item.seq);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(second.run.inputTokens, null);
  assert.equal(second.run.outputTokens, null);
  assert.equal(second.run.usageReports, 0);
});
