import Anthropic from "@anthropic-ai/sdk";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import type { AgentBackend, BackendRequest, Message, ModelInfo, ToolCall } from "../types.ts";
import type { HttpProviderOptions } from "./openai.ts";
import { parseArguments, runToolLoop } from "./loop.ts";

function toMessages(messages: Message[]): MessageParam[] {
  return messages.map((message): MessageParam => {
    if (message.role === "user") return message;
    if (message.role === "tool") {
      return {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: message.toolCallId,
          content: message.content,
          is_error: message.isError,
        }],
      };
    }
    return {
      role: "assistant",
      content: [
        ...(message.content ? [{ type: "text" as const, text: message.content }] : []),
        ...(message.toolCalls ?? []).map((call) => ({
          type: "tool_use" as const, id: call.id, name: call.name, input: call.arguments,
        })),
      ],
    };
  });
}

export class AnthropicBackend implements AgentBackend {
  readonly client: Anthropic;

  constructor(options: HttpProviderOptions) {
    if (!options.apiKey.trim()) throw new Error("Configure an API key for this model connection before running an agent.");
    this.client = new Anthropic({
      apiKey: options.apiKey,
      authToken: null,
      baseURL: options.baseUrl,
      logLevel: "off",
      maxRetries: 0,
      timeout: 120_000,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  async listModels(signal: AbortSignal): Promise<ModelInfo[]> {
    const models: ModelInfo[] = [];
    for await (const model of this.client.models.list({}, { signal })) {
      models.push({ id: model.id, label: model.display_name });
      if (models.length > 1_000) throw new Error("The provider returned more than 1,000 models.");
    }
    return models;
  }

  run(request: BackendRequest) {
    return runToolLoop(request, async (messages, onText) => {
      const stream = this.client.messages.stream({
        model: request.agent.model,
        max_tokens: 8_192,
        system: request.agent.instructions,
        messages: toMessages(messages),
        ...(request.tools.length ? {
          tools: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: { ...tool.inputSchema, type: "object" as const },
          })),
        } : {}),
      }, { signal: request.signal });
      stream.on("text", onText);
      const message = await stream.finalMessage();
      request.emit({ type: "usage", usage: {
        inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens,
      } });
      if (message.stop_reason !== "end_turn" && message.stop_reason !== "tool_use") {
        throw new Error(`Claude generation stopped: ${message.stop_reason ?? "unknown reason"}.`);
      }
      const calls: ToolCall[] = [];
      for (const block of message.content) {
        if (block.type === "tool_use") {
          calls.push({ id: block.id, name: block.name, arguments: parseArguments(block.input) });
        }
      }
      if (message.stop_reason === "tool_use" && !calls.length) {
        throw new Error("Claude omitted its tool calls.");
      }
      return calls;
    });
  }
}
