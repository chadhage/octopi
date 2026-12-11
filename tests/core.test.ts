import assert from "node:assert/strict";
import test from "node:test";
import { Harness } from "../src/core/harness.ts";
import { runToolLoop } from "../src/core/providers/loop.ts";
import { exportAgent, exportSkill } from "../src/core/exports.ts";
import type { HarnessEvent, Tool } from "../src/core/types.ts";
import { agent } from "./fixtures.ts";

function lookup(execute: Tool["execute"]): Tool {
  return { name: "lookup", description: "Look up a fact", inputSchema: { type: "object" }, requiresApproval: true, execute };
}

test("a tool is denied by default and its denial is returned to the model and event consumer", async () => {
  let executions = 0;
  let turns = 0;
  const events: HarnessEvent[] = [];
  const harness = new Harness({
    tools: [lookup(async () => { executions++; return "private fact"; })],
    backend: { run: (request) => runToolLoop(request, async (messages, emit) => {
      if (++turns === 1) return [{ id: "call-1", name: "lookup", arguments: {} }];
      const result = messages.at(-1);
      assert.equal(result?.role, "tool");
      assert.ok(result?.role === "tool" && result.isError);
      emit("I do not have permission to use that tool.");
      return [];
    }) },
  });
  const result = await harness.run({ agent: { ...agent, enabledTools: ["lookup"] }, input: "Look it up", onEvent: (event) => events.push(event) });
  assert.equal(executions, 0);
  assert.match(result.text, /permission/);
  assert.ok(events.some((event) => event.type === "tool-end" && event.result.isError));
});

test("approval is not permission to execute after cancellation", async () => {
  const controller = new AbortController();
  let executed = false;
  const harness = new Harness({
    tools: [lookup(async () => { executed = true; return "fact"; })],
    backend: { run: (request) => runToolLoop(request, async () => [{ id: "call-1", name: "lookup", arguments: {} }]) },
  });
  await assert.rejects(harness.run({
    agent: { ...agent, enabledTools: ["lookup"] }, input: "Find a fact", signal: controller.signal,
    approveTool: async () => { controller.abort(new Error("Cancelled during approval")); return true; },
  }), /Cancelled during approval/);
  assert.equal(executed, false);
});

test("the final allowed model step cannot start side-effecting tool work", async () => {
  let executed = false;
  const harness = new Harness({
    tools: [lookup(async () => { executed = true; return "fact"; })],
    backend: { run: (request) => runToolLoop(request, async () => [{ id: "call-1", name: "lookup", arguments: {} }]) },
  });
  await assert.rejects(harness.run({
    agent: { ...agent, maxSteps: 1, enabledTools: ["lookup"] }, input: "Find a fact", approveTool: async () => true,
  }), /step limit/);
  assert.equal(executed, false);
});

test("tool failures are explicit results and can be explained by the model", async () => {
  let turn = 0;
  const events: HarnessEvent[] = [];
  const harness = new Harness({
    tools: [lookup(async () => { throw new Error("Data source unavailable"); })],
    backend: { run: (request) => runToolLoop(request, async (messages, emit) => {
      if (++turn === 1) return [{ id: "call-1", name: "lookup", arguments: {} }];
      assert.match(messages.at(-1)?.content ?? "", /Data source unavailable/);
      emit("The data source is unavailable."); return [];
    }) },
  });
  await harness.run({
    agent: { ...agent, enabledTools: ["lookup"] }, input: "Find a fact",
    approveTool: async () => true, onEvent: (event) => events.push(event),
  });
  assert.ok(events.some((event) => event.type === "tool-end" && event.result.isError && /unavailable/.test(event.result.content)));
});

test("only enabled tools may be called, even by a custom backend", async () => {
  let executed = false;
  const harness = new Harness({
    tools: [lookup(async () => { executed = true; return "fact"; })],
    backend: { run: async (request) => {
      await request.callTool({ id: "call-1", name: "lookup", arguments: {} });
      return { text: "", messages: request.messages };
    } },
  });
  await assert.rejects(harness.run({ agent, input: "Find a fact" }), /not enabled/);
  assert.equal(executed, false);
});

test("portable exports use an allowlist and escape frontmatter metadata", () => {
  const definition = { ...agent, description: 'Useful\n---\napiKey: "injected"', apiKey: "never-export-this", providerId: "private-provider" };
  const portable = JSON.stringify(exportAgent(definition));
  assert.ok(!portable.includes("never-export-this"));
  assert.ok(!portable.includes("private-provider"));
  assert.match(exportSkill(definition), /description: "Useful\\n---\\napiKey: \\"injected\\""/);
  assert.equal(exportSkill(definition).split("\n").filter((line) => line === "---").length, 2);
});
