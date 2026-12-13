import { randomUUID } from "node:crypto";
import type { AgentBackend, RunOptions, RunResult, TokenUsage, Tool, ToolCall, ToolResult } from "./types.ts";

export class Harness {
  readonly backend: AgentBackend;
  readonly tools: Map<string, Tool>;

  constructor(options: { backend: AgentBackend; tools?: Tool[] }) {
    this.backend = options.backend;
    this.tools = new Map();
    for (const tool of options.tools ?? []) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) || this.tools.has(tool.name)) {
        throw new Error(`Invalid or duplicate tool name: ${tool.name}`);
      }
      this.tools.set(tool.name, tool);
    }
  }

  async run(options: RunOptions): Promise<RunResult> {
    const { agent } = options;
    if (!options.input.trim() || !agent.model.trim()) {
      throw new Error("A user message and model ID are required.");
    }
    if (!Number.isInteger(agent.maxSteps) || agent.maxSteps < 1 || agent.maxSteps > 32) {
      throw new Error("maxSteps must be an integer between 1 and 32.");
    }
    const signal = options.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    let usage: TokenUsage | undefined;
    const emit: NonNullable<RunOptions["onEvent"]> = (event) => {
      if (event.type === "usage") {
        const values = [event.usage.inputTokens, event.usage.outputTokens];
        if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) {
          throw new Error("The provider reported invalid token usage.");
        }
        usage = {
          inputTokens: (usage?.inputTokens ?? 0) + event.usage.inputTokens,
          outputTokens: (usage?.outputTokens ?? 0) + event.usage.outputTokens,
        };
        if (![usage.inputTokens, usage.outputTokens].every(Number.isSafeInteger)) {
          throw new Error("The provider's total token usage exceeded the supported range.");
        }
      }
      options.onEvent?.(event);
    };
    const tools = [...new Set(agent.enabledTools)].map((name) => {
      const tool = this.tools.get(name);
      if (!tool) throw new Error(`Enabled tool is unavailable: ${name}`);
      return tool;
    });
    const allowed = new Map(tools.map((tool) => [tool.name, tool]));
    const seen = new Set<string>();
    let toolCount = 0;
    const callTool = async (requested: ToolCall): Promise<ToolResult> => {
      signal.throwIfAborted();
      const call = structuredClone(requested);
      const tool = allowed.get(call.name);
      if (!tool) throw new Error(`The model requested a tool that is not enabled: ${call.name}`);
      if (seen.has(call.id)) throw new Error("The model repeated a tool call ID.");
      seen.add(call.id);
      if (++toolCount > agent.maxSteps * 8) throw new Error("Tool call limit reached.");
      emit({ type: "tool-start", call, displayName: tool.displayName ?? tool.name });
      let result: ToolResult;
      try {
        const approved = !tool.requiresApproval ||
          (options.approveTool ? await options.approveTool(call, tool, signal) : false);
        signal.throwIfAborted();
        if (!approved) {
          result = { content: "Tool execution was denied. Do not retry without permission.", isError: true };
        } else {
          const content = await tool.execute(call.arguments, signal);
          signal.throwIfAborted();
          if (Buffer.byteLength(content) > 65_536) {
            throw new Error("Tool output exceeded 64 KiB. Narrow the tool request.");
          }
          result = { content, isError: false };
        }
      } catch (error) {
        signal.throwIfAborted();
        result = { content: error instanceof Error ? error.message : "Tool execution failed.", isError: true };
      }
      emit({ type: "tool-end", callId: call.id, result });
      return result;
    };
    const messages = [...(options.history ?? []), { role: "user" as const, content: options.input }];
    if (Buffer.byteLength(JSON.stringify(messages)) > 1_048_576) {
      throw new Error("Conversation context exceeds 1 MiB. Start a new conversation.");
    }
    const checkpoint = options.onCheckpoint ?? (() => {});
    checkpoint(messages);
    const result = await this.backend.run({
      sessionId: options.sessionId ?? randomUUID(),
      agent,
      messages,
      tools,
      signal,
      emit,
      callTool,
      checkpoint,
    });
    if (!usage && result.usage) emit({ type: "usage", usage: result.usage });
    checkpoint(result.messages);
    return { ...result, ...(usage ? { usage } : {}) };
  }
}
