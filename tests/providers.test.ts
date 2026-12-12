import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { Harness } from "../src/core/harness.ts";
import { OpenAIBackend } from "../src/core/providers/openai.ts";
import { AnthropicBackend } from "../src/core/providers/anthropic.ts";
import type { HarnessEvent, Tool } from "../src/core/types.ts";
import { agent, anthropicStream, openaiChunk, openaiStream } from "./fixtures.ts";

const tool: Tool = {
  name: "lookup", description: "Find a fact",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  requiresApproval: true,
  execute: async (input) => { assert.equal(input.query, "answer"); return "42"; },
};

test("HTTP adapters reject missing user credentials instead of falling back to host credentials", () => {
  const options = { baseUrl: "https://model.example", apiKey: "" };
  assert.throws(() => new OpenAIBackend(options), /Configure an API key/);
  assert.throws(() => new AnthropicBackend(options), /Configure an API key/);
});

test("OpenAI-compatible streaming assembles fragmented tool arguments and sends the actual tool result", async () => {
  let requests = 0;
  const events: HarnessEvent[] = [];
  const backend = new OpenAIBackend({
    baseUrl: "https://model.example/v1", apiKey: "fixture-key",
    fetch: async (input, init) => {
      assert.equal(input.toString(), "https://model.example/v1/chat/completions");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-key");
      const body = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown(), tool_call_id: z.string().optional() })) })
        .parse(JSON.parse(String(init?.body)));
      if (++requests === 1) return openaiStream([
        openaiChunk({ content: "Checking." }),
        openaiChunk({ tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "lookup", arguments: '{"que' } }] }),
        openaiChunk({ tool_calls: [{ index: 0, function: { arguments: 'ry":"answer"}' } }] }, "tool_calls"),
      ]);
      assert.deepEqual(body.messages.at(-1), { role: "tool", content: "42", tool_call_id: "call-1" });
      return openaiStream([openaiChunk({ content: "The answer is 42." }, "stop")]);
    },
  });
  const result = await new Harness({ backend, tools: [tool] }).run({
    agent: { ...agent, enabledTools: ["lookup"] }, input: "Find the answer",
    approveTool: async () => true, onEvent: (event) => events.push(event),
  });
  assert.equal(result.text, "Checking.\n\nThe answer is 42.");
  assert.equal(events.filter((event) => event.type === "delta").map((event) => event.text).join(""), result.text);
  assert.equal(requests, 2);
});

test("a truncated OpenAI-compatible stream is not reported as a successful response", async () => {
  const backend = new OpenAIBackend({
    baseUrl: "https://model.example/v1", apiKey: "fixture-key",
    fetch: async () => openaiStream([openaiChunk({ content: "A partial answer" })]),
  });
  const events: HarnessEvent[] = [];
  await assert.rejects(new Harness({ backend }).run({ agent, input: "Hello", onEvent: (event) => events.push(event) }), /prematurely/);
  assert.ok(events.some((event) => event.type === "delta"));
});

test("usage-only final stream chunks are reported once even when they have no choices", async () => {
  const events: HarnessEvent[] = [];
  const backend = new OpenAIBackend({
    baseUrl: "https://model.example/v1", apiKey: "fixture-key",
    fetch: async () => openaiStream([
      openaiChunk({ content: "Done." }, "stop"),
      { ...openaiChunk({}), choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } },
    ]),
  });
  const result = await new Harness({ backend }).run({ agent, input: "Hello", onEvent: (event) => events.push(event) });
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 8 });
  assert.equal(events.filter((event) => event.type === "usage").length, 1);
});

test("provider HTTP errors are surfaced without automatically retrying billable work", async () => {
  let requests = 0;
  const backend = new OpenAIBackend({
    baseUrl: "https://model.example/v1", apiKey: "fixture-key",
    fetch: async () => {
      requests++;
      return new Response(JSON.stringify({ error: { message: "Invalid credential", type: "authentication_error" } }), {
        status: 401, headers: { "content-type": "application/json" },
      });
    },
  });
  await assert.rejects(new Harness({ backend }).run({ agent, input: "Hello" }), /Invalid credential/);
  assert.equal(requests, 1);
});

test("Claude streaming preserves tool-use IDs and passes tool results through the Messages protocol", async () => {
  let requests = 0;
  const backend = new AnthropicBackend({
    baseUrl: "https://model.example", apiKey: "claude-fixture-key",
    fetch: async (input, init) => {
      assert.equal(input.toString(), "https://model.example/v1/messages");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer claude-fixture-key");
      if (++requests === 1) return anthropicStream({ type: "tool", name: "lookup", arguments: '{"query":"answer"}' });
      const body = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) })
        .parse(JSON.parse(String(init?.body)));
      assert.deepEqual(body.messages.at(-1), {
        role: "user", content: [{ type: "tool_result", tool_use_id: "claude-tool-1", content: "42", is_error: false }],
      });
      return anthropicStream({ type: "text", text: "Claude found 42." });
    },
  });
  const result = await new Harness({ backend, tools: [tool] }).run({
    agent: { ...agent, enabledTools: ["lookup"] }, input: "Find the answer", approveTool: async () => true,
  });
  assert.equal(result.text, "Claude found 42.");
  assert.equal(requests, 2);
});

test("Claude stream errors remain failures even after some text has been streamed", async () => {
  const backend = new AnthropicBackend({
    baseUrl: "https://model.example", apiKey: "fixture-key",
    fetch: async () => new Response(
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Provider overloaded"}}\n\n',
      { headers: { "content-type": "text/event-stream" } },
    ),
  });
  await assert.rejects(new Harness({ backend }).run({ agent, input: "Hello" }), /Provider overloaded/);
});
