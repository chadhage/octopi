import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AgentDefinition, BackendRequest, RunResult } from "../src/core/types.ts";
import type { ServerConfig } from "../src/server/config.ts";
import { hashPassword } from "../src/server/crypto.ts";
import type { Store } from "../src/server/store.ts";
import type { IsolatedToolDefinition, PodmanCommand } from "../src/server/tool-runner.ts";

export const password = "Local-fixture-password-123!";
export const agent: AgentDefinition = {
  name: "Test agent", description: "Test-only fixture", instructions: "Help the user.",
  model: "fixture-model", enabledTools: [], maxSteps: 4,
};
export const origin = "http://localhost:3000";

export function config(database = ":memory:", encryptionKey = randomBytes(32)): ServerConfig {
  return {
    host: "127.0.0.1", port: 0, publicOrigin: origin, database, encryptionKey,
    allowedOrigins: ["https://model.example", "https://other.example"],
    production: false, trustProxy: false,
    staticDirectory: resolve("tests", "no-static-files"),
    copilotDirectory: resolve("tests", "unused-copilot-state"),
  };
}

export function isolatedToolFixture(name: string, execute: (input: string, signal: AbortSignal) => Promise<string>) {
  const tool: IsolatedToolDefinition = {
    name, description: "Fixture tool", inputSchema: { type: "object" }, image: `sha256:${"a".repeat(64)}`,
  };
  const toolCommand: PodmanCommand = async ([verb], options) => {
    if (verb === "info") return "true v2";
    if (verb === "start" && options?.input !== undefined && options.signal) return execute(options.input, options.signal);
    return "";
  };
  return { config: { ...config(), isolatedTools: [tool] }, toolCommand };
}

export async function account(store: Store, username = "alice") {
  const user = store.createUser(username, await hashPassword(password));
  const session = store.createSession(user.id, "Test device");
  return { user, cookie: `octopi_session=${session.token}` };
}

export function request(app: FastifyInstance, cookie: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown) {
  return app.inject({
    method, url, headers: { cookie, origin, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

export async function createAgent(app: FastifyInstance, cookie: string, enabledTools: string[] = []) {
  const providerResponse = await request(app, cookie, "POST", "/api/providers", {
    name: "Fixture model", kind: "byok", protocol: "openai", baseUrl: "https://model.example/v1",
    defaultModel: agent.model, apiKey: "fixture-key-not-a-real-credential",
  });
  if (providerResponse.statusCode !== 201) throw new Error(providerResponse.body);
  const providerId = z.object({ id: z.string() }).parse(providerResponse.json()).id;
  const agentResponse = await request(app, cookie, "POST", "/api/agents", { ...agent, enabledTools, providerId });
  if (agentResponse.statusCode !== 201) throw new Error(agentResponse.body);
  return { id: z.object({ id: z.string() }).parse(agentResponse.json()).id, providerId };
}

export async function conversation(app: FastifyInstance, cookie: string, agentId: string) {
  const response = await request(app, cookie, "POST", "/api/conversations", { agentId });
  if (response.statusCode !== 201) throw new Error(response.body);
  return z.object({ id: z.string() }).parse(response.json()).id;
}

export function echo(request: BackendRequest): Promise<RunResult> {
  const latest = request.messages.at(-1);
  const text = `Reply to: ${latest?.content}`;
  request.emit({ type: "delta", text });
  return Promise.resolve({ text, messages: [...request.messages, { role: "assistant", content: text }] });
}

export async function eventually<T>(read: () => T | undefined, timeout = 2_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for the expected state.");
}

export function openaiStream(chunks: unknown[]): Response {
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("")}data: [DONE]\r\n\r\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

export function openaiChunk(delta: unknown, finish: string | null = null) {
  return {
    id: "fixture-completion", object: "chat.completion.chunk", created: 1, model: agent.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

export function anthropicStream(content: { type: "text"; text: string } | { type: "tool"; name: string; arguments: string }): Response {
  const block = content.type === "text" ? { type: "text", text: "" } :
    { type: "tool_use", id: "claude-tool-1", name: content.name, input: {} };
  const delta = content.type === "text" ? { type: "text_delta", text: content.text } :
    { type: "input_json_delta", partial_json: content.arguments };
  const events = [
    { type: "message_start", message: { id: "fixture-claude", type: "message", role: "assistant", model: agent.model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: content.type === "text" ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}
