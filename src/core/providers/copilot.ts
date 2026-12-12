import { mkdir } from "node:fs/promises";
import { CopilotClient, RuntimeConnection } from "@github/copilot-sdk";
import type { CopilotSession, SessionConfigBase, Tool as CopilotTool } from "@github/copilot-sdk";
import type { AgentBackend, BackendRequest, ModelInfo } from "../types.ts";
import { parseArguments } from "./loop.ts";

export interface CopilotBackendOptions {
  token: string;
  stateDirectory: string;
  cliPath?: string;
}

export class CopilotBackend implements AgentBackend {
  readonly options: CopilotBackendOptions;

  constructor(options: CopilotBackendOptions) {
    if (!options.token.trim()) throw new Error("Copilot requires this user's GitHub token.");
    this.options = options;
  }

  private async createClient() {
    await mkdir(this.options.stateDirectory, { recursive: true, mode: 0o700 });
    const environment: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (/^(path|systemroot|windir|temp|tmp|home|userprofile|appdata|localappdata|https?_proxy|no_proxy)$/i.test(name)) {
        environment[name] = value;
      }
    }
    return new CopilotClient({
      mode: "empty",
      baseDirectory: this.options.stateDirectory,
      workingDirectory: this.options.stateDirectory,
      gitHubToken: this.options.token,
      useLoggedInUser: false,
      logLevel: "error",
      env: environment,
      ...(this.options.cliPath ? {
        connection: RuntimeConnection.forStdio({ path: this.options.cliPath }),
      } : {}),
    });
  }

  async listModels(signal: AbortSignal): Promise<ModelInfo[]> {
    const client = await this.createClient();
    let stopping: Promise<Error[]> | undefined;
    const stop = () => { stopping ??= client.stop(); return stopping; };
    const abort = () => { void stop(); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      await client.start();
      signal.throwIfAborted();
      const models = await client.listModels();
      signal.throwIfAborted();
      if (models.length > 1_000) throw new Error("Copilot returned more than 1,000 models.");
      return models.map((model) => ({ id: model.id, label: model.name }));
    } finally {
      signal.removeEventListener("abort", abort);
      const errors = await stop();
      if (errors.length) throw new AggregateError(errors, "Copilot model discovery cleanup failed.");
    }
  }

  async run(request: BackendRequest) {
    const client = await this.createClient();
    let session: CopilotSession | undefined;
    let abortTask: Promise<void> | undefined;
    let abortError: unknown;
    let limitError: Error | undefined;
    let turns = 0;
    const abort = () => {
      if (abortTask) return;
      const task = session ? session.abort() : client.stop().then((errors) => {
        if (errors.length) throw new AggregateError(errors, "Copilot startup cancellation failed.");
      });
      abortTask = task.catch((error: unknown) => { abortError = error; });
    };
    request.signal.addEventListener("abort", abort, { once: true });
    try {
      request.signal.throwIfAborted();
      const tools: CopilotTool<unknown>[] = request.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        defer: "never",
        skipPermission: true,
        handler: async (args, invocation) => {
          request.signal.throwIfAborted();
          if (turns >= request.agent.maxSteps) {
            throw new Error("Agent step limit reached before further tools could run.");
          }
          const result = await request.callTool({
            id: invocation.toolCallId,
            name: tool.name,
            arguments: parseArguments(args),
          });
          return {
            textResultForLlm: result.content,
            resultType: result.isError ? "failure" : "success",
          };
        },
      }));
      const config: SessionConfigBase = {
        model: request.agent.model,
        gitHubToken: this.options.token,
        clientName: "octopi",
        streaming: true,
        systemMessage: { mode: "replace", content: request.agent.instructions },
        tools,
        availableTools: tools.map((tool) => `custom:${tool.name}`),
        excludedTools: ["builtin:*", "mcp:*"],
        includedBuiltinAgents: [],
        includedBuiltinSkills: [],
        enableConfigDiscovery: false,
        skipCustomInstructions: true,
        enableSkills: false,
        enableFileHooks: false,
        enableHostGitOperations: false,
        enableSessionStore: false,
        enableSessionTelemetry: false,
        skipEmbeddingRetrieval: true,
        embeddingCacheStorage: "in-memory",
        infiniteSessions: { enabled: false },
        onPermissionRequest: () => ({ kind: "denied-by-rules", rules: [] }),
        hooks: {
          onPreToolUse: (input) => ({
            permissionDecision: request.tools.some((tool) => tool.name === input.toolName) &&
              turns < request.agent.maxSteps && !limitError
              ? "allow" : "deny",
            permissionDecisionReason: "Only explicitly registered Octopi tools are permitted.",
          }),
        },
      };
      await client.start();
      request.signal.throwIfAborted();
      const existing = await client.getSessionMetadata(request.sessionId);
      request.signal.throwIfAborted();
      if (!existing && request.messages.length > 1) {
        throw new Error("The native Copilot session is missing. Restore its state or start a new conversation.");
      }
      session = existing
        ? await client.resumeSession(request.sessionId, {
          ...config, continuePendingWork: false, allowTranscriptRecovery: false,
        })
        : await client.createSession({ ...config, sessionId: request.sessionId });
      request.signal.throwIfAborted();
      let text = "";
      let currentMessage = "";
      const streamed = new Set<string>();
      const emit = (messageId: string, delta: string) => {
        if (!delta || request.signal.aborted || limitError) return;
        if (currentMessage && currentMessage !== messageId && text) {
          text += "\n\n";
          request.emit({ type: "delta", text: "\n\n" });
        }
        currentMessage = messageId;
        text += delta;
        if (text.length > 200_000) {
          limitError = new Error("Model output exceeded the run limit.");
          abort();
          return;
        }
        request.emit({ type: "delta", text: delta });
      };
      session.on((event) => {
        if (event.agentId) return;
        if (event.type === "assistant.usage" &&
            typeof event.data.inputTokens === "number" && typeof event.data.outputTokens === "number") {
          request.emit({ type: "usage", usage: {
            inputTokens: event.data.inputTokens, outputTokens: event.data.outputTokens,
          } });
        }
        if (event.type === "assistant.turn_start" && ++turns > request.agent.maxSteps) {
          limitError = new Error("Agent step limit reached.");
          abort();
        }
        if (event.type === "assistant.message_delta") {
          streamed.add(event.data.messageId);
          emit(event.data.messageId, event.data.deltaContent);
        }
        if (event.type === "assistant.message" && !streamed.has(event.data.messageId)) {
          emit(event.data.messageId, event.data.content);
        }
      });
      const latest = request.messages.at(-1);
      if (!latest || latest.role !== "user") throw new Error("Copilot requires a user message.");
      await session.sendAndWait({ prompt: latest.content }, 600_000);
      request.signal.throwIfAborted();
      if (limitError) throw limitError;
      if (!text) throw new Error("Copilot returned no assistant response.");
      return { text, messages: [...request.messages, { role: "assistant" as const, content: text }] };
    } finally {
      request.signal.removeEventListener("abort", abort);
      if (abortTask) await abortTask;
      const cleanupErrors: unknown[] = [];
      if (abortError) cleanupErrors.push(abortError);
      if (session) {
        try { await session.disconnect(); } catch (error) { cleanupErrors.push(error); }
      }
      cleanupErrors.push(...await client.stop());
      if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Copilot runtime cleanup failed.");
    }
  }
}
