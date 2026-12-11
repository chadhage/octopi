import { z } from "zod";
import type { AgentDefinition, HarnessEvent, ToolCall } from "../core/types.ts";

export const providerSchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(["openai", "copilot", "claude", "grok", "muse", "byok"]),
  protocol: z.enum(["openai", "anthropic", "copilot"]),
  baseUrl: z.string().trim().max(2_048),
  defaultModel: z.string().trim().min(1).max(200),
  apiKey: z.string().max(16_384).nullable().optional(),
});
export type ProviderInput = z.infer<typeof providerSchema>;
export type ProviderView = Omit<ProviderInput, "apiKey"> & { id: string; hasKey: boolean };

export const agentSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500).default(""),
  instructions: z.string().trim().min(1).max(32_000),
  providerId: z.string().uuid(),
  model: z.string().trim().min(1).max(200),
  maxSteps: z.number().int().min(1).max(32).default(8),
  enabledTools: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).max(128).default([]),
});
export type AgentInput = z.infer<typeof agentSchema>;
export type AgentView = AgentInput & { id: string };

export const mcpSchema = z.object({
  name: z.string().trim().min(1).max(80),
  url: z.string().trim().url().max(2_048),
  headers: z.record(z.string().regex(/^[!#$%&'*+.^_`|~0-9a-zA-Z-]+$/), z.string().max(16_384)).optional(),
});
export type McpInput = z.infer<typeof mcpSchema>;
export type McpView = Omit<McpInput, "headers"> & { id: string; headerNames: string[] };
export interface ToolView { name: string; displayName: string; description: string }

export const loginSchema = z.object({
  username: z.string().trim().min(1).max(80),
  password: z.string().min(1).max(1_024),
});
export const newPasswordSchema = z.string()
  .min(12, "Password must contain at least 12 characters.")
  .max(1_024, "Password must contain at most 1024 characters.");
export const preferencesSchema = z.object({
  theme: z.enum(["dark", "light", "system"]).default("dark"),
  defaultAgentId: z.string().uuid().nullable().default(null),
});
export type Preferences = z.infer<typeof preferencesSchema>;

export interface UserView { id: string; username: string }
export interface ConversationView {
  id: string;
  agentId: string;
  agentName: string;
  title: string;
  updatedAt: number;
  activeRunId: string | null;
}
export interface ChatMessageView {
  id: string;
  role: "user" | "assistant";
  content: string;
  status: "pending" | "complete" | "failed" | "cancelled";
  error: string | null;
}
export type RunStatus = "running" | "awaiting-approval" | "completed" | "failed" | "cancelled";
export type RunEvent = HarnessEvent
  | { type: "started"; assistantMessageId: string }
  | { type: "approval-required"; approvalId: string; call: ToolCall; displayName: string; expiresAt: number }
  | { type: "approval-resolved"; approvalId: string; approved: boolean }
  | { type: "completed" }
  | { type: "error"; message: string; cancelled: boolean };
export interface StoredRunEvent { seq: number; event: RunEvent }
export interface RunView {
  id: string;
  conversationId: string;
  assistantMessageId: string;
  status: RunStatus;
}
export interface ConversationDetail {
  conversation: ConversationView;
  agent: AgentDefinition;
  messages: ChatMessageView[];
  activeRun: RunView | null;
}

export const userViewSchema = z.object({ id: z.string(), username: z.string() });
export const providerViewSchema = providerSchema.omit({ apiKey: true }).extend({
  id: z.string(), hasKey: z.boolean(),
});
export const agentViewSchema = agentSchema.extend({ id: z.string() });
export const mcpViewSchema = mcpSchema.omit({ headers: true }).extend({
  id: z.string(), headerNames: z.array(z.string()),
});
export const toolViewSchema = z.object({ name: z.string(), displayName: z.string(), description: z.string() });
export const conversationViewSchema = z.object({
  id: z.string(), agentId: z.string(), agentName: z.string(), title: z.string(),
  updatedAt: z.number(), activeRunId: z.string().nullable(),
});
export const chatMessageViewSchema = z.object({
  id: z.string(), role: z.enum(["user", "assistant"]), content: z.string(),
  status: z.enum(["pending", "complete", "failed", "cancelled"]), error: z.string().nullable(),
});
export const runViewSchema = z.object({
  id: z.string(), conversationId: z.string(), assistantMessageId: z.string(),
  status: z.enum(["running", "awaiting-approval", "completed", "failed", "cancelled"]),
});
export const conversationDetailSchema = z.object({
  conversation: conversationViewSchema, agent: agentSchema,
  messages: z.array(chatMessageViewSchema), activeRun: runViewSchema.nullable(),
});
const toolCallSchema = z.object({
  id: z.string(), name: z.string(), arguments: z.record(z.string(), z.unknown()),
});
export const runEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("delta"), text: z.string() }),
  z.object({ type: z.literal("tool-start"), call: toolCallSchema, displayName: z.string() }),
  z.object({
    type: z.literal("tool-end"), callId: z.string(),
    result: z.object({ content: z.string(), isError: z.boolean() }),
  }),
  z.object({ type: z.literal("started"), assistantMessageId: z.string() }),
  z.object({
    type: z.literal("approval-required"), approvalId: z.string(), call: toolCallSchema,
    displayName: z.string(), expiresAt: z.number(),
  }),
  z.object({ type: z.literal("approval-resolved"), approvalId: z.string(), approved: z.boolean() }),
  z.object({ type: z.literal("completed") }),
  z.object({ type: z.literal("error"), message: z.string(), cancelled: z.boolean() }),
]);
export const agentPackageSchema = z.object({
  format: z.literal("octopi.agent"),
  version: z.literal(1),
  agent: agentSchema.omit({ providerId: true, enabledTools: true }),
  requiredTools: z.array(z.string()),
});
