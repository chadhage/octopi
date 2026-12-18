import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { Harness } from "../core/harness.ts";
import { OpenAIBackend } from "../core/providers/openai.ts";
import { AnthropicBackend } from "../core/providers/anthropic.ts";
import { connectMcp } from "../core/mcp.ts";
import type { AgentBackend, Message, Tool, ToolCall } from "../core/types.ts";
import type { Environment } from "./config.ts";
import { originFetch, operatorUrl, required } from "./config.ts";
import { ExecutionStore } from "./store.ts";
import type { Claim } from "./store.ts";

export function backendFor(provider: string, env: Environment = process.env): AgentBackend {
  const selected = z.enum(["openai", "anthropic"]).parse(provider);
  const openai = selected === "openai";
  const baseUrl = openai
    ? env.OPENAI_BASE_URL ?? "https://api.openai.com/v1"
    : env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com";
  operatorUrl(baseUrl);
  const options = { baseUrl, apiKey: required(env, openai ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY"),
    fetch: originFetch(baseUrl) };
  return openai ? new OpenAIBackend({ ...options, includeUsage: true }) : new AnthropicBackend(options);
}

export async function operatorTools(env: Environment = process.env, signal?: AbortSignal) {
  const definitions = z.array(z.strictObject({
    id: z.string().min(1), name: z.string().min(1), url: z.url(),
    headers: z.record(z.string(), z.string()).optional(),
  })).max(16).parse(JSON.parse(env.MCP_SERVERS_JSON ?? "[]") as unknown);
  const connections: Awaited<ReturnType<typeof connectMcp>>[] = [];
  try {
    for (const definition of definitions) {
      connections.push(await connectMcp({
        id: definition.id, name: definition.name, url: definition.url,
        ...(definition.headers ? { headers: definition.headers } : {}),
        fetch: originFetch(definition.url), ...(signal ? { signal } : {}),
      }));
    }
    return {
      tools: connections.flatMap((connection) => connection.tools).map((tool) => ({ ...tool, requiresApproval: true })),
      close: async () => { await Promise.allSettled(connections.map((connection) => connection.close())); },
    };
  } catch (error) {
    await Promise.allSettled(connections.map((connection) => connection.close()));
    throw error;
  }
}

export interface WorkerOptions {
  backend?: (claim: Claim) => AgentBackend;
  tools?: Tool[];
  log?: (event: Record<string, unknown>) => void;
}

export async function executeClaim(store: ExecutionStore, claim: Claim, stop: AbortSignal, options: WorkerOptions = {}): Promise<void> {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, stop, AbortSignal.timeout(600_000)]);
  let pending = Promise.resolve();
  let persistenceError: unknown;
  const enqueue = (work: () => Promise<void>) => {
    pending = pending.then(work).catch((error: unknown) => {
      persistenceError = error;
      controller.abort();
    });
  };
  const flush = async () => {
    await pending;
    if (persistenceError) throw persistenceError;
    signal.throwIfAborted();
  };
  let heartbeatPending = Promise.resolve();
  const heartbeat = setInterval(() => {
    heartbeatPending = heartbeatPending.then(async () => {
      if (!await store.heartbeat(claim)) controller.abort();
    }).catch(() => { controller.abort(); });
  }, 5_000);
  try {
    const tools = (options.tools ?? []).map((tool): Tool => ({
      ...tool, requiresApproval: true,
      execute: async (input, callSignal) => {
        await flush();
        // A fenced durable marker is committed before the irreversible external call.
        await store.emit(claim, "tool-executing", { name: tool.name });
        callSignal.throwIfAborted();
        return tool.execute(input, callSignal);
      },
    }));
    const backend = options.backend?.(claim) ?? backendFor(claim.agent.provider);
    const durableBackend: AgentBackend = {
      run: async (request) => {
        await flush();
        await store.emit(claim, "provider-started", { provider: claim.agent.provider });
        return backend.run(request);
      },
    };
    const approveTool = async (call: ToolCall): Promise<boolean> => {
      await flush();
      const approval = await store.requestApproval(claim, call);
      while (true) {
        signal.throwIfAborted();
        const decision = await store.decision(claim, approval.id);
        if (decision !== null) return decision;
        await delay(500, undefined, { signal });
      }
    };
    const harness = new Harness({ backend: durableBackend, tools });
    const result = await harness.run({
      agent: claim.agent, input: claim.input, sessionId: claim.conversationId,
      history: claim.messages, signal,
      onEvent: (event) => {
        const snapshot = structuredClone(event);
        enqueue(() => store.emit(claim, snapshot.type, snapshot));
      },
      onCheckpoint: (messages: Message[]) => {
        const snapshot = structuredClone(messages);
        enqueue(() => store.checkpoint(claim, snapshot));
      },
      approveTool,
    });
    await flush();
    await store.checkpoint(claim, result.messages);
    await store.finish(claim, "completed");
  } catch {
    // Raw SDK failures can contain credentials, request bodies and tool arguments.
    await pending;
    await store.finish(claim, stop.aborted ? "failed" : signal.aborted ? "cancelled" : "failed",
      stop.aborted ? "interrupted" : signal.aborted ? "cancelled_or_timed_out" : "execution_failed").catch(() => {});
    options.log?.({ event: "run_failed", runId: claim.id });
  } finally {
    clearInterval(heartbeat);
    await heartbeatPending;
  }
}

export async function runWorker(store: ExecutionStore, signal: AbortSignal, options: WorkerOptions = {}): Promise<void> {
  while (!signal.aborted) {
    try {
      await store.reap();
      const claim = await store.claim();
      if (claim) {
        options.log?.({ event: "run_started", runId: claim.id });
        await executeClaim(store, claim, signal, options);
      } else {
        await delay(500, undefined, { signal });
      }
    } catch {
      if (signal.aborted) break;
      options.log?.({ event: "worker_poll_failed" });
      await delay(1_000, undefined, { signal }).catch(() => {});
    }
  }
}
