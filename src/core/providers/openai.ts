import OpenAI from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { AgentBackend, BackendRequest, Message, ModelInfo, TokenUsage, ToolCall } from "../types.ts";
import { parseArguments, runToolLoop } from "./loop.ts";

export interface HttpProviderOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  includeUsage?: boolean;
}

function toMessage(message: Message): ChatCompletionMessageParam {
  if (message.role === "tool") {
    return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
  if (message.role === "user") return message;
  return {
    role: "assistant",
    content: message.content || null,
    ...(message.toolCalls?.length ? {
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function" as const,
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      })),
    } : {}),
  };
}

export class OpenAIBackend implements AgentBackend {
  readonly client: OpenAI;
  readonly includeUsage: boolean;

  constructor(options: HttpProviderOptions) {
    if (!options.apiKey.trim()) throw new Error("Configure an API key for this model connection before running an agent.");
    this.includeUsage = options.includeUsage ?? false;
    this.client = new OpenAI({
      apiKey: options.apiKey,
      adminAPIKey: null,
      organization: null,
      project: null,
      webhookSecret: null,
      baseURL: options.baseUrl,
      logLevel: "off",
      maxRetries: 0,
      timeout: 120_000,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  async listModels(signal: AbortSignal): Promise<ModelInfo[]> {
    const models: ModelInfo[] = [];
    for await (const model of this.client.models.list({ signal })) {
      models.push({ id: model.id, label: model.id });
      if (models.length > 1_000) throw new Error("The provider returned more than 1,000 models.");
    }
    return models;
  }

  run(request: BackendRequest) {
    return runToolLoop(request, async (messages, onText) => {
      const stream = await this.client.chat.completions.create({
        model: request.agent.model,
        messages: [{ role: "system", content: request.agent.instructions }, ...messages.map(toMessage)],
        stream: true,
        ...(this.includeUsage ? { stream_options: { include_usage: true } } : {}),
        ...(request.tools.length ? {
          tools: request.tools.map((tool) => ({
            type: "function" as const,
            function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
          })),
        } : {}),
      }, { signal: request.signal });
      const pending = new Map<number, { id: string; name: string; arguments: string }>();
      let finish: string | null = null;
      let usage: TokenUsage | undefined;
      for await (const chunk of stream) {
        if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
        const choice = chunk.choices[0];
        if (!choice) continue;
        if (choice.delta.content) onText(choice.delta.content);
        if (choice.delta.refusal) onText(choice.delta.refusal);
        if (choice.finish_reason) finish = choice.finish_reason;
        for (const delta of choice.delta.tool_calls ?? []) {
          const call = pending.get(delta.index) ?? { id: "", name: "", arguments: "" };
          if (delta.id) call.id += delta.id;
          if (delta.function?.name) call.name += delta.function.name;
          if (delta.function?.arguments) call.arguments += delta.function.arguments;
          if (call.arguments.length > 65_536) throw new Error("Tool arguments exceeded 64 KiB.");
          pending.set(delta.index, call);
        }
      }
      if (usage) request.emit({ type: "usage", usage });
      if (finish !== "stop" && finish !== "tool_calls") {
        throw new Error(finish ? `Model generation stopped: ${finish}.` : "The model stream ended prematurely.");
      }
      const calls: ToolCall[] = [];
      for (const [, call] of [...pending].sort(([a], [b]) => a - b)) {
        if (!call.id || !call.name) throw new Error("The model returned an incomplete tool call.");
        calls.push({ id: call.id, name: call.name, arguments: parseArguments(call.arguments) });
      }
      if (finish === "tool_calls" && !calls.length) throw new Error("The provider omitted its tool calls.");
      return calls;
    });
  }
}
