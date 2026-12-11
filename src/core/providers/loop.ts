import type { BackendRequest, Message, RunResult, ToolCall } from "../types.ts";

export type ModelTurn = (
  messages: Message[],
  onText: (delta: string) => void,
) => Promise<ToolCall[]>;

export async function runToolLoop(request: BackendRequest, turn: ModelTurn): Promise<RunResult> {
  const messages = [...request.messages];
  let text = "";
  for (let step = 0; step < request.agent.maxSteps; step++) {
    request.signal.throwIfAborted();
    if (Buffer.byteLength(JSON.stringify(messages)) > 1_048_576) {
      throw new Error("Conversation context exceeds 1 MiB. Narrow tool results or start a new conversation.");
    }
    let content = "";
    const calls = await turn(messages, (delta) => {
      request.signal.throwIfAborted();
      if (!delta) return;
      if (!content && text) {
        text += "\n\n";
        request.emit({ type: "delta", text: "\n\n" });
      }
      content += delta;
      text += delta;
      if (text.length > 200_000) throw new Error("Model output exceeded the run limit.");
      request.emit({ type: "delta", text: delta });
    });
    messages.push({ role: "assistant", content, ...(calls.length ? { toolCalls: calls } : {}) });
    request.checkpoint(messages);
    if (!calls.length) {
      if (!content) throw new Error("The provider returned an empty response.");
      return { text, messages };
    }
    if (step + 1 === request.agent.maxSteps) {
      throw new Error("Agent step limit reached before further tools could run.");
    }
    for (const call of calls) {
      const result = await request.callTool(call);
      messages.push({ role: "tool", toolCallId: call.id, ...result });
      request.checkpoint(messages);
    }
  }
  throw new Error("Agent step limit reached.");
}

export function parseArguments(value: string | unknown): Record<string, unknown> {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value || "{}") : value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("The model returned tool arguments that are not a JSON object.");
  }
  return Object.fromEntries(Object.entries(parsed));
}
