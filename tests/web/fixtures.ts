import { afterEach, expect, vi } from "vitest";
import type { AgentView, ConversationDetail, ConversationView, ProviderView, RunSummary, RunView, ToolView } from "../../src/shared/contracts.ts";

export const providerId = "11111111-1111-4111-8111-111111111111";
export const agentId = "22222222-2222-4222-8222-222222222222";
export const conversationId = "33333333-3333-4333-8333-333333333333";
export const verified = { model: "fixture-model", status: "verified" as const, checkedAt: 1_700_000_000_000, code: null, message: "Verified" };
export const provider: ProviderView = {
  id: providerId, name: "Fixture connection", kind: "byok", protocol: "openai", baseUrl: "https://model.example/v1",
  defaultModel: "fixture-model", hasKey: true, revision: "revision-1", verification: verified,
};
export const agent: AgentView = {
  id: agentId, name: "Fixture agent", description: "A fixture companion", instructions: "Help with fixture questions.",
  providerId, model: "fixture-model", maxSteps: 8, enabledTools: [],
};
export const conversation: ConversationView = {
  id: conversationId, agentId, agentName: agent.name, title: "Fixture conversation", updatedAt: 1_700_000_000_000, activeRunId: null,
};
export const activeRun: RunView = { id: "run-1", conversationId, assistantMessageId: "assistant-1", status: "running" };
export const runSummary: RunSummary = {
  ...activeRun, status: "completed", model: "fixture-model", startedAt: 1_700_000_000_000,
  finishedAt: 1_700_000_002_000, firstTokenAt: 1_700_000_000_500,
  inputTokens: 10, outputTokens: 3, usageReports: 1, error: null, errorCode: null,
};
export const tool: ToolView = { name: "lookup", displayName: "Fixture lookup", description: "Look up a fixture fact" };
export const diagnostics = {
  generatedAt: 1_700_000_000_000, version: "0.1.0", nodeVersion: "v22.18.0", platform: "test", schemaVersion: 1,
  readiness: { status: "ready", code: null }, counts: { providers: 1, agents: 1, mcpServers: 0, deviceSessions: 2, activeRuns: 0 },
  limits: { concurrentRuns: 4, runTimeoutMinutes: 10, approvalTimeoutMinutes: 2 },
};
export function detail(running = false): ConversationDetail {
  return {
    conversation: { ...conversation, activeRunId: running ? activeRun.id : null }, agent, activeRun: running ? activeRun : null,
    messages: running ? [
      { id: "user-1", role: "user", content: "Fixture question", status: "complete", error: null },
      { id: "assistant-1", role: "assistant", content: "", status: "pending", error: null },
    ] : [],
  };
}

type Handler = (init: RequestInit | undefined) => unknown | Promise<unknown>;
const routers: ApiFixture[] = [];
export class ApiFixture {
  readonly handlers = new Map<string, Handler>();
  readonly unexpected: string[] = [];
  readonly fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    const handler = this.handlers.get(key);
    if (!handler) { this.unexpected.push(key); throw new Error(`Unexpected fixture request: ${key}`); }
    const result = await handler(init);
    if (result instanceof Response) return result.clone();
    return result === undefined ? new Response(null, { status: 204 }) : Response.json(result);
  });
  constructor() {
    this.on("GET", "/api/auth/mode", { mode: "standalone" });
    routers.push(this); vi.stubGlobal("fetch", this.fetch);
  }
  on(method: string, url: string, value: unknown) { return this.handle(method, url, () => value); }
  handle(method: string, url: string, handler: Handler) { this.handlers.set(`${method} ${url}`, handler); return this; }
  workspace() {
    return this.on("GET", "/api/auth/me", { user: { id: "user-1", username: "fixture-user" } })
      .on("GET", "/api/providers", { providers: [provider] }).on("GET", "/api/agents", { agents: [agent] })
      .on("GET", "/api/mcp", { servers: [] }).on("GET", "/api/conversations", { conversations: [conversation] })
      .on("GET", "/api/tools", { tools: [tool] }).on("GET", "/api/preferences", { theme: "dark", defaultAgentId: null })
      .on("GET", "/api/ready", { status: "ready", code: null })
      .on("GET", "/api/diagnostics", diagnostics).on("GET", "/api/account/sessions", { sessions: [] })
      .on("GET", `/api/conversations/${conversationId}`, detail());
  }
}
afterEach(() => {
  for (const router of routers) expect(router.unexpected).toEqual([]);
  routers.length = 0;
});
export function failure(status = 500, message = "Fixture request failed", code?: string) {
  return Response.json({ error: message, ...(code ? { code } : {}) }, { status });
}
export function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
