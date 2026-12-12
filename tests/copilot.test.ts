import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach, mock } from "node:test";
import type { TestContext } from "node:test";
import type { CopilotClient as Client, SessionConfigBase, Tool as SdkTool } from "@github/copilot-sdk";
import type { BackendRequest, HarnessEvent, ToolCall } from "../src/core/types.ts";
import { agent } from "./fixtures.ts";

type ClientOptions = NonNullable<ConstructorParameters<typeof Client>[0]>;
type Event = {
  type: "assistant.message" | "assistant.message_delta" | "assistant.usage" | "assistant.turn_start";
  agentId?: string;
  data: { messageId?: string; content?: string; deltaContent?: string; inputTokens?: number; outputTokens?: number };
};
const state = {
  clients: [] as FakeClient[],
  sessionConfig: undefined as SessionConfigBase | undefined,
  listener: undefined as ((event: Event) => void) | undefined,
  existing: false,
  created: 0, resumed: 0, stops: 0, aborts: 0, disconnects: 0,
  models: [{ id: "fixture-model", name: "Fixture model" }],
  stopErrors: [] as Error[],
  disconnectError: undefined as Error | undefined,
  abortError: undefined as Error | undefined,
  start: async () => {},
  send: async () => {},
};
function emit(event: Event) { assert.ok(state.listener); state.listener(event); }
class FakeClient {
  readonly options: ClientOptions;
  constructor(options: ClientOptions) { this.options = options; state.clients.push(this); }
  async start() { await state.start(); }
  async stop() { state.stops++; return state.stopErrors; }
  async listModels() { return state.models; }
  async getSessionMetadata() { return state.existing ? { sessionId: "fixture-session" } : undefined; }
  async createSession(config: SessionConfigBase) { state.created++; return this.session(config); }
  async resumeSession(_id: string, config: SessionConfigBase) { state.resumed++; return this.session(config); }
  session(config: SessionConfigBase) {
    state.sessionConfig = config;
    return {
      on(listener: (event: Event) => void) { state.listener = listener; },
      async sendAndWait() { await state.send(); },
      async abort() { state.aborts++; if (state.abortError) throw state.abortError; },
      async disconnect() { state.disconnects++; if (state.disconnectError) throw state.disconnectError; },
    };
  }
}
mock.module("@github/copilot-sdk", {
  namedExports: { CopilotClient: FakeClient, RuntimeConnection: { forStdio: (options: { path: string }) => ({ stdio: options }) } },
});
const { CopilotBackend } = await import("../src/core/providers/copilot.ts");

beforeEach(() => {
  state.clients = []; state.sessionConfig = undefined; state.listener = undefined;
  state.existing = false; state.created = 0; state.resumed = 0; state.stops = 0; state.aborts = 0; state.disconnects = 0;
  state.models = [{ id: "fixture-model", name: "Fixture model" }]; state.stopErrors = [];
  state.disconnectError = undefined; state.abortError = undefined; state.start = async () => {};
  state.send = async () => { emit({ type: "assistant.message", data: { messageId: "answer", content: "Fixture reply" } }); };
});

async function backend(t: TestContext, cliPath?: string) {
  const directory = await mkdtemp(join(tmpdir(), "octopi-sdk-fixture-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return new CopilotBackend({ token: "fixture-token", stateDirectory: directory, ...(cliPath ? { cliPath } : {}) });
}
function request(controller = new AbortController()) {
  const events: HarnessEvent[] = [], calls: ToolCall[] = [];
  const input: BackendRequest = {
    sessionId: "fixture-session", agent: { ...agent, enabledTools: ["lookup"] },
    messages: [{ role: "user", content: "Hello" }], signal: controller.signal,
    tools: [{ name: "lookup", description: "Fixture lookup", inputSchema: { type: "object" }, requiresApproval: true, execute: async () => "unused" }],
    emit: (event) => events.push(event), checkpoint() {},
    callTool: async (call) => { calls.push(call); return { content: "Fixture result", isError: false }; },
  };
  return { input, events, calls };
}
function sdkTool() {
  const tool: SdkTool<unknown> | undefined = state.sessionConfig?.tools?.[0];
  assert.ok(tool?.handler);
  return tool;
}
const invocation = { sessionId: "fixture-session", toolCallId: "call-1", toolName: "lookup", arguments: {} };

test("Copilot isolates its runtime and forwards streamed replies, usage, and approved custom tools", async (t) => {
  assert.throws(() => new CopilotBackend({ token: " ", stateDirectory: "unused" }), /requires.*token/);
  const runner = await backend(t, "fixture-cli");
  const { input, events, calls } = request();
  const prior = process.env.OCTOPI_TEST_BLOCKED;
  process.env.OCTOPI_TEST_BLOCKED = "fixture-environment-value";
  t.after(() => { if (prior === undefined) delete process.env.OCTOPI_TEST_BLOCKED; else process.env.OCTOPI_TEST_BLOCKED = prior; });
  state.send = async () => {
    const config = state.sessionConfig;
    assert.ok(config);
    assert.deepEqual(config.availableTools, ["custom:lookup"]);
    assert.deepEqual(config.excludedTools, ["builtin:*", "mcp:*"]);
    assert.equal(config.enableConfigDiscovery, false);
    assert.equal(config.enableHostGitOperations, false);
    assert.equal(config.enableSessionStore, false);
    const permission = config.onPermissionRequest;
    assert.ok(permission);
    assert.deepEqual(await permission({ kind: "read", path: "fixture-file", intention: "Fixture" }, { sessionId: input.sessionId }),
      { kind: "denied-by-rules", rules: [] });
    const hook = config.hooks?.onPreToolUse;
    assert.ok(hook);
    const hookInput = { sessionId: input.sessionId, timestamp: new Date(), workingDirectory: runner.options.stateDirectory, toolArgs: {} };
    const allowed = await hook({ ...hookInput, toolName: "lookup" }, { sessionId: input.sessionId });
    const denied = await hook({ ...hookInput, toolName: "builtin_read" }, { sessionId: input.sessionId });
    assert.ok(allowed); assert.ok(denied);
    assert.equal(allowed.permissionDecision, "allow"); assert.equal(denied.permissionDecision, "deny");
    const tool = sdkTool();
    assert.ok(tool.handler);
    assert.deepEqual(await tool.handler('{"query":"fixture"}', invocation), { textResultForLlm: "Fixture result", resultType: "success" });
    input.callTool = async () => ({ content: "Lookup unavailable", isError: true });
    assert.deepEqual(await tool.handler({}, invocation), { textResultForLlm: "Lookup unavailable", resultType: "failure" });
    emit({ type: "assistant.message", agentId: "child-agent", data: { messageId: "hidden", content: "Ignore child output" } });
    emit({ type: "assistant.turn_start", data: {} });
    emit({ type: "assistant.usage", data: {} });
    emit({ type: "assistant.usage", data: { inputTokens: 2 } });
    emit({ type: "assistant.usage", data: { inputTokens: 2, outputTokens: 3 } });
    emit({ type: "assistant.message_delta", data: { messageId: "one", deltaContent: "" } });
    emit({ type: "assistant.message_delta", data: { messageId: "one", deltaContent: "Hello" } });
    emit({ type: "assistant.message", data: { messageId: "one", content: "Must not duplicate streamed text" } });
    emit({ type: "assistant.message", data: { messageId: "two", content: "Again" } });
  };
  const result = await runner.run(input);
  assert.equal(result.text, "Hello\n\nAgain");
  assert.deepEqual(calls, [{ id: "call-1", name: "lookup", arguments: { query: "fixture" } }]);
  assert.ok(events.some((event) => event.type === "usage" && event.usage.outputTokens === 3));
  const options = state.clients[0]?.options;
  assert.ok(options);
  assert.equal(options.useLoggedInUser, false); assert.equal(options.mode, "empty");
  assert.equal(options.env?.OCTOPI_TEST_BLOCKED, undefined);
  assert.deepEqual(options.connection, { stdio: { path: "fixture-cli" } });
  assert.equal(state.disconnects, 1); assert.equal(state.stops, 1);
});

test("Copilot resumes only existing native state and never silently reconstructs lost history", async (t) => {
  const runner = await backend(t);
  const { input } = request();
  input.messages.push({ role: "assistant", content: "Earlier answer" }, { role: "user", content: "Continue" });
  await assert.rejects(runner.run(input), /native Copilot session is missing/);
  assert.equal(state.created, 0);
  state.existing = true;
  assert.equal((await runner.run(input)).text, "Fixture reply");
  assert.equal(state.resumed, 1);
  assert.ok(state.sessionConfig && "continuePendingWork" in state.sessionConfig);
  assert.equal(state.sessionConfig.continuePendingWork, false);
  assert.ok("allowTranscriptRecovery" in state.sessionConfig);
  assert.equal(state.sessionConfig.allowTranscriptRecovery, false);
});

test("Copilot refuses absent or non-user prompts and empty assistant responses", async (t) => {
  const runner = await backend(t);
  for (const messages of [[], [{ role: "assistant" as const, content: "Not a prompt" }]]) {
    await assert.rejects(runner.run({ ...request().input, messages }), /requires a user message/);
  }
  state.send = async () => {};
  await assert.rejects(runner.run(request().input), /no assistant response/);
  assert.equal(state.disconnects, 3);
});

test("Copilot turn and output limits abort once and prevent subsequent custom tool work", async (t) => {
  const runner = await backend(t);
  const { input } = request();
  input.agent.maxSteps = 1;
  state.send = async () => {
    emit({ type: "assistant.turn_start", data: {} });
    const tool = sdkTool(); assert.ok(tool.handler);
    await assert.rejects(Promise.resolve().then(() => tool.handler?.({}, invocation)), /step limit/);
    emit({ type: "assistant.turn_start", data: {} });
    emit({ type: "assistant.turn_start", data: {} });
    const hook = state.sessionConfig?.hooks?.onPreToolUse; assert.ok(hook);
    const decision = await hook({ sessionId: input.sessionId, timestamp: new Date(), workingDirectory: runner.options.stateDirectory, toolName: "lookup", toolArgs: {} },
      { sessionId: input.sessionId });
    assert.ok(decision); assert.equal(decision.permissionDecision, "deny");
    emit({ type: "assistant.message", data: { messageId: "late", content: "Too late" } });
  };
  await assert.rejects(runner.run(input), /step limit/);
  assert.equal(state.aborts, 1);
  state.send = async () => {
    emit({ type: "assistant.message", data: { messageId: "large", content: "x".repeat(200_001) } });
    emit({ type: "assistant.message", data: { messageId: "late", content: "Too late" } });
  };
  await assert.rejects(runner.run(request().input), /output exceeded/);
  assert.equal(state.aborts, 2);
});

test("Copilot cancellation during startup never creates a session; active cancellation aborts the session", async (t) => {
  const runner = await backend(t);
  const startup = new AbortController();
  state.start = async () => { startup.abort(new Error("Startup cancelled")); };
  await assert.rejects(runner.run(request(startup).input), /Startup cancelled/);
  assert.equal(state.created, 0); assert.equal(state.aborts, 0);
  state.start = async () => {};
  const active = new AbortController();
  state.send = async () => {
    active.abort(new Error("User cancelled"));
    emit({ type: "assistant.message", data: { messageId: "late", content: "Ignore" } });
    const tool = sdkTool(); assert.ok(tool.handler);
    await assert.rejects(Promise.resolve().then(() => tool.handler?.({}, invocation)), /User cancelled/);
  };
  await assert.rejects(runner.run(request(active).input), /User cancelled/);
  assert.equal(state.aborts, 1);
  const before = new AbortController(); before.abort(new Error("Already cancelled"));
  await assert.rejects(runner.run(request(before).input), /Already cancelled/);
});

test("Copilot reports disconnect, stop, and cancellation cleanup failures explicitly", async (t) => {
  const runner = await backend(t);
  state.disconnectError = new Error("Disconnect failed"); state.stopErrors = [new Error("Stop failed")];
  await assert.rejects(runner.run(request().input), (error: unknown) =>
    error instanceof AggregateError && error.errors.length === 2 && /cleanup failed/.test(error.message));
  state.disconnectError = undefined; state.stopErrors = [];
  state.abortError = new Error("Abort failed");
  const active = new AbortController();
  state.send = async () => { active.abort(); };
  await assert.rejects(runner.run(request(active).input), (error: unknown) =>
    error instanceof AggregateError && error.errors.some((item: unknown) => item instanceof Error && item.message === "Abort failed"));
  state.stopErrors = [new Error("Startup stop failed")];
  const startup = new AbortController();
  state.start = async () => { startup.abort(); };
  await assert.rejects(runner.run(request(startup).input), /cleanup failed/);
});

test("Copilot model discovery bounds catalogs, respects cancellation, and checks cleanup", async (t) => {
  const runner = await backend(t);
  assert.deepEqual(await runner.listModels(new AbortController().signal), [{ id: "fixture-model", label: "Fixture model" }]);
  state.models = Array.from({ length: 1_001 }, () => ({ id: "fixture", name: "Fixture" }));
  await assert.rejects(runner.listModels(new AbortController().signal), /more than 1,000/);
  const controller = new AbortController();
  state.start = async () => { controller.abort(new Error("Catalog cancelled")); };
  const stops = state.stops;
  await assert.rejects(runner.listModels(controller.signal), /Catalog cancelled/);
  assert.equal(state.stops, stops + 1);
  state.start = async () => {}; state.stopErrors = [new Error("Catalog stop failed")];
  await assert.rejects(runner.listModels(new AbortController().signal), /discovery cleanup failed/);
});
