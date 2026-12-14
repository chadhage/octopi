import { join } from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { Harness } from "../core/harness.ts";
import { connectMcp, mcpToolPrefix } from "../core/mcp.ts";
import { OpenAIBackend } from "../core/providers/openai.ts";
import { AnthropicBackend } from "../core/providers/anthropic.ts";
import { CopilotBackend } from "../core/providers/copilot.ts";
import type { AgentBackend, RunResult, Tool, ToolCall } from "../core/types.ts";
import type { ServerConfig } from "./config.ts";
import { restrictedFetch } from "./config.ts";
import { HttpError } from "./errors.ts";
import { entraRoles } from "./collaboration.ts";
import type { RunRecord, Store } from "./store.ts";

export type BackendFactory = (provider: ReturnType<Store["getProvider"]>, userId: string) => AgentBackend;
type Approval = {
  runId: string;
  expiresAt: number;
  settle: (approved: boolean, actor?: string) => void;
};

export class RunManager {
  readonly store: Store;
  readonly config: ServerConfig;
  readonly logger: FastifyBaseLogger;
  readonly tools: Tool[];
  readonly backendFactory: BackendFactory;
  readonly fetch: typeof globalThis.fetch;
  readonly tasks = new Map<string, { userId: string; conversationId: string; controller: AbortController; done: Promise<void> }>();
  readonly approvals = new Map<string, Approval>();
  readonly approvalTimeout: number;
  private closing = false;

  constructor(options: {
    store: Store; config: ServerConfig; logger: FastifyBaseLogger; tools?: Tool[];
    backendFactory?: BackendFactory; fetch?: typeof globalThis.fetch; approvalTimeout?: number;
  }) {
    this.store = options.store;
    this.config = options.config;
    this.logger = options.logger;
    this.tools = options.tools ?? [];
    this.fetch = restrictedFetch(options.config.allowedOrigins, options.fetch);
    this.approvalTimeout = options.approvalTimeout ?? 300_000;
    this.backendFactory = options.backendFactory ?? ((provider, userId) => {
      if (provider.protocol === "copilot") {
        return new CopilotBackend({
          token: provider.apiKey ?? "",
          stateDirectory: join(this.config.copilotDirectory, userId),
          ...(process.env.COPILOT_CLI_PATH ? { cliPath: process.env.COPILOT_CLI_PATH } : {}),
        });
      }
      const settings = {
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey ?? "",
        fetch: this.fetch,
      };
      return provider.protocol === "anthropic" ? new AnthropicBackend(settings) :
        new OpenAIBackend({ ...settings, includeUsage: provider.kind === "openai" });
    });
    this.store.recoverInterruptedRuns();
    this.drainQueue();
  }

  start(userId: string, conversationId: string, input: string) {
    const access = this.store.collaboration.requireWritable(userId, conversationId);
    if (access.scope !== "private") {
      const queued = this.store.enqueueRun(userId, conversationId, input);
      this.drainQueue();
      return this.store.getRun(userId, queued.id);
    }
    if (this.atCapacity(userId)) throw new HttpError(429, "At most four runs may be active per user.");
    const run = this.store.beginRun(userId, conversationId, input);
    this.launch(run, !!access.collaborativeHistory || access.personalPlugin);
    return run;
  }

  private atCapacity(userId: string) {
    return [...this.tasks.values()].filter((task) => task.userId === userId).length >= 4;
  }

  unpublishAgent(userId: string, workspaceId: string, agentId: string) {
    this.store.collaboration.unpublishAgent(userId, workspaceId, agentId);
    for (const task of this.tasks.values()) {
      if (task.userId !== userId) continue;
      const access = this.store.collaboration.conversation(userId, task.conversationId);
      if (access?.workspaceId === workspaceId && access.readOnly) {
        task.controller.abort(new Error("The team agent was unpublished."));
      }
    }
    this.drainQueue();
  }

  revokeRemovedPluginRuns(userId: string) {
    for (const task of this.tasks.values()) {
      if (task.userId === userId && this.store.collaboration.conversation(userId, task.conversationId)?.pluginRemoved) {
        task.controller.abort(new Error("A plugin used by this conversation was removed."));
      }
    }
    this.drainQueue();
  }

  private drainQueue() {
    if (this.closing) return;
    // Read fresh heads after rejecting stale entries so a revoked submitter cannot block the thread.
    let rejected: boolean;
    do {
      rejected = false;
      for (const entry of this.store.readyQueuedRuns()) {
        const ownerAccess = this.store.collaboration.requireConversation(entry.ownerId, entry.conversationId);
        const access = entry.submittedBy && this.store.collaboration.conversation(entry.submittedBy, entry.conversationId);
        const options = this.store.collaboration.options(entry.ownerId);
        if (ownerAccess.readOnly || !access || access.scope === "private" || !(access.scope === "shared" ? options.shared : options.workspaces)) {
          const run = this.store.getRun(entry.ownerId, entry.id);
          this.store.finishRun(run, "cancelled", { type: "error", cancelled: true, code: "COLLABORATION_REVOKED",
            message: ownerAccess.pluginRemoved ? "This queued turn was cancelled because a plugin was removed." :
              ownerAccess.readOnly ? "This queued turn was cancelled because the team agent was unpublished." :
              "This queued turn was cancelled because collaboration access changed." });
          rejected = true;
          continue;
        }
        if (this.atCapacity(entry.ownerId)) continue;
        this.launch(this.store.promoteRun(entry.ownerId, entry.id), true);
      }
    } while (rejected);
  }

  private launch(run: RunRecord, collaborative = false) {
    const controller = new AbortController();
    const done = Promise.resolve().then(() => this.execute(run, controller, collaborative)).finally(() => {
      this.tasks.delete(run.id);
      this.drainQueue();
    }).catch((error: unknown) => {
      this.logger.error({ runId: run.id, err: error }, "Could not persist run outcome");
    });
    this.tasks.set(run.id, { userId: run.userId, conversationId: run.conversationId, controller, done });
  }

  private async execute(run: RunRecord, controller: AbortController, collaborative: boolean) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]);
    const connections: Awaited<ReturnType<typeof connectMcp>>[] = [];
    const secrets: string[] = [];
    let result: RunResult | undefined;
    let failure: unknown;
    try {
      signal.throwIfAborted();
      const agent = this.store.conversation(run.userId, run.conversationId);
      const provider = this.store.getProvider(run.userId, agent.providerId);
      if (provider.apiKey) secrets.push(provider.apiKey);
      const tools: Tool[] = this.tools.map((tool) => ({
        ...tool,
        execute: (args, signal) => {
          const { collaboration } = this.store;
          const owner = collaboration.requireConversation(run.userId, run.conversationId);
          if (owner.readOnly || !run.submittedBy ||
            !collaboration.hasRole(run.userId, entraRoles.user) ||
            !collaboration.hasRole(run.submittedBy, entraRoles.user) ||
            !collaboration.conversation(run.submittedBy, run.conversationId)) {
            throw new HttpError(403, "Isolated tool execution is no longer authorized.");
          }
          if (owner.scope !== "private") {
            collaboration.requireScope(run.userId, owner.scope);
            collaboration.requireScope(run.submittedBy, owner.scope);
          }
          return tool.execute(args, signal);
        },
      }));
      for (const server of this.store.listMcp(run.userId)) {
        if (!agent.enabledTools.some((name) => name.startsWith(mcpToolPrefix(server.id)))) continue;
        const settings = this.store.getMcp(run.userId, server.id);
        secrets.push(...Object.values(settings.headers));
        const connection = await connectMcp({ ...settings, fetch: this.fetch, signal });
        connections.push(connection);
        tools.push(...connection.tools);
      }
      const harness = new Harness({
        backend: this.backendFactory(provider, run.userId),
        tools: collaborative ? tools.map((tool) => tool.requiresApproval ? tool : {
          name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
          ...(tool.displayName !== undefined ? { displayName: tool.displayName } : {}),
          requiresApproval: true, execute: tool.execute.bind(tool),
        }) : tools,
      });
      result = await harness.run({
        agent,
        sessionId: run.conversationId,
        input: run.input,
        history: this.store.history(run.conversationId),
        signal,
        onCheckpoint: (messages) => this.store.checkpoint(run.id, messages),
        onEvent: (event) => {
          if (event.type === "delta") this.store.appendText(run.id, event.text);
          this.store.appendEvent(run.id, event);
        },
        approveTool: (call, tool) => this.approve(run, call, tool, signal),
      });
      signal.throwIfAborted();
    } catch (error) {
      failure = error;
    } finally {
      const closed = await Promise.allSettled(connections.map((connection) => connection.close()));
      const errors = closed.flatMap((entry) => entry.status === "rejected" ? [entry.reason] : []);
      if (errors.length) failure = new AggregateError([...(failure ? [failure] : []), ...errors], "MCP cleanup failed.");
    }
    if (failure || !result) {
      let message = failure instanceof Error ? failure.message : "The run failed without a result.";
      if (signal.aborted) {
        message = controller.signal.aborted ? "Run cancelled." : "Run timed out after ten minutes.";
      }
      for (const secret of secrets) if (secret) message = message.replaceAll(secret, "[redacted]");
      message = message.slice(0, 2_000);
      this.logger.warn({ runId: run.id, error: message }, "Agent run did not complete");
      this.store.finishRun(run, controller.signal.aborted ? "cancelled" : "failed", {
        type: "error", message, cancelled: controller.signal.aborted,
        code: controller.signal.aborted ? "CANCELLED" : signal.aborted ? "RUN_TIMEOUT" : "RUN_FAILED",
      });
      return;
    }
    this.store.finishRun(run, "completed", { type: "completed" }, result.messages, result.text);
  }

  private approve(run: RunRecord, call: ToolCall, tool: Tool, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const expiresAt = Date.now() + this.approvalTimeout;
    const id = this.store.createApproval(run.id, expiresAt);
    return new Promise((resolve, reject) => {
      const settle = (approved: boolean, actor?: string) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.approvals.delete(id);
        try {
          this.store.resolveApproval(run.id, id, approved, actor);
          resolve(approved);
        } catch (error) { reject(error); }
      };
      const onAbort = () => settle(false);
      const timer = setTimeout(() => settle(false), this.approvalTimeout);
      this.approvals.set(id, { runId: run.id, expiresAt, settle });
      signal.addEventListener("abort", onAbort, { once: true });
      this.store.appendEvent(run.id, {
        type: "approval-required", approvalId: id, call,
        displayName: tool.displayName ?? tool.name, expiresAt,
      });
    });
  }

  decide(userId: string, runId: string, approvalId: string, approved: boolean, actor?: string) {
    this.requireModeration(userId, runId);
    const approval = this.approvals.get(approvalId);
    if (!approval || approval.runId !== runId) throw new HttpError(409, "Approval is no longer pending.");
    if (Date.now() >= approval.expiresAt) {
      approval.settle(false);
      throw new HttpError(410, "Approval expired. The tool was not executed.");
    }
    approval.settle(approved, actor);
  }

  cancel(userId: string, runId: string) {
    const run = this.requireModeration(userId, runId);
    if (run.status === "queued") {
      this.store.finishRun(run, "cancelled", { type: "error", cancelled: true, code: "CANCELLED", message: "Queued turn cancelled." });
      this.drainQueue();
      return;
    }
    const task = this.tasks.get(runId);
    if (!task) throw new HttpError(409, "The run is no longer active.");
    task.controller.abort(new Error("Run cancelled."));
  }

  private requireModeration(userId: string, runId: string) {
    const run = this.store.getRun(userId, runId);
    if (!this.store.collaboration.requireConversation(userId, run.conversationId).canModerate) {
      throw new HttpError(403, "Your policy does not allow you to approve or cancel this run.");
    }
    return run;
  }

  async close() {
    this.closing = true;
    for (const task of this.tasks.values()) task.controller.abort(new Error("Server is shutting down."));
    await Promise.all([...this.tasks.values()].map((task) => task.done));
  }
}
