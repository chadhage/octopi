export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type Message =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] | undefined }
  | { role: "tool"; content: string; toolCallId: string; isError: boolean };

export interface ToolResult {
  content: string;
  isError: boolean;
}

export interface Tool {
  name: string;
  displayName?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  requiresApproval: boolean;
  execute: (input: Record<string, unknown>, signal: AbortSignal) => Promise<string>;
}

export interface AgentDefinition {
  name: string;
  description: string;
  instructions: string;
  model: string;
  enabledTools: string[];
  maxSteps: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ModelInfo {
  id: string;
  label: string;
}

export type HarnessEvent =
  | { type: "delta"; text: string }
  | { type: "usage"; usage: TokenUsage }
  | { type: "tool-start"; call: ToolCall; displayName: string }
  | { type: "tool-end"; callId: string; result: ToolResult };

export interface BackendRequest {
  sessionId: string;
  agent: AgentDefinition;
  messages: Message[];
  tools: Tool[];
  signal: AbortSignal;
  emit: (event: HarnessEvent) => void;
  checkpoint: (messages: Message[]) => void;
  callTool: (call: ToolCall) => Promise<ToolResult>;
}

export interface RunResult {
  text: string;
  messages: Message[];
  usage?: TokenUsage;
}

export interface AgentBackend {
  run: (request: BackendRequest) => Promise<RunResult>;
  listModels?: (signal: AbortSignal) => Promise<ModelInfo[]>;
}

export interface RunOptions {
  agent: AgentDefinition;
  input: string;
  sessionId?: string;
  history?: Message[];
  signal?: AbortSignal;
  onEvent?: (event: HarnessEvent) => void;
  onCheckpoint?: (messages: Message[]) => void;
  approveTool?: (call: ToolCall, tool: Tool, signal: AbortSignal) => Promise<boolean>;
}
