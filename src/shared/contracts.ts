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
export const connectionCheckSchema = z.object({
  model: z.string(),
  status: z.enum(["verified", "failed"]),
  checkedAt: z.number(),
  code: z.string().nullable(),
  message: z.string(),
});
export type ConnectionCheck = z.infer<typeof connectionCheckSchema>;
export type ProviderView = Omit<ProviderInput, "apiKey"> & {
  id: string; hasKey: boolean; revision?: string | undefined; verification?: ConnectionCheck | null | undefined;
};
export const modelCatalogSchema = z.object({
  models: z.array(z.object({ id: z.string(), label: z.string() })).max(1_000),
});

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
export const conversationAgentSchema = agentSchema.pick({ name: true, description: true, model: true });
export type AgentView = AgentInput & { id: string };

export const mcpSchema = z.object({
  name: z.string().trim().min(1).max(80),
  url: z.string().trim().url().max(2_048),
  headers: z.record(z.string().regex(/^[!#$%&'*+.^_`|~0-9a-zA-Z-]+$/), z.string().max(16_384)).optional(),
});
export type McpInput = z.infer<typeof mcpSchema>;
export type McpView = Omit<McpInput, "headers"> & { id: string; headerNames: string[]; managedByPlugin?: boolean | undefined };
export interface ToolView { name: string; displayName: string; description: string }

export const loginSchema = z.object({
  username: z.string().trim().min(1).max(80),
  password: z.string().min(1).max(1_024),
});
export const newPasswordSchema = z.string()
  .min(12, "Password must contain at least 12 characters.")
  .max(1_024, "Password must contain at most 1024 characters.");
export const conversationScopeSchema = z.enum(["private", "shared", "workspace"]);
export const conversationDestinationSchema = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("private") }),
  z.object({ scope: z.literal("shared") }),
  z.object({ scope: z.literal("workspace"), workspaceId: z.string().uuid() }),
]);
export type ConversationDestination = z.infer<typeof conversationDestinationSchema>;
export const collaborationRulesSchema = z.object({
  memberModeration: z.boolean().optional(), memberAgentEditing: z.boolean().optional(),
});
export const conversationRulesSchema = collaborationRulesSchema.pick({ memberModeration: true });
export const workspaceRoleSchema = z.enum(["member", "editor"]);
export const memberInputSchema = z.object({ username: loginSchema.shape.username, role: workspaceRoleSchema.default("member") });
export const memberViewSchema = z.object({ id: z.string(), username: z.string(), role: workspaceRoleSchema });
export const workspaceInputSchema = z.object({
  name: z.string().trim().min(1).max(80), rules: collaborationRulesSchema.default({}),
});
export const workspaceViewSchema = workspaceInputSchema.extend({
  id: z.string(), owner: z.boolean(), canEditAgents: z.boolean(),
});
export const sharedAgentEditSchema = agentSchema.pick({ name: true, description: true, instructions: true });
export const sharedAgentViewSchema = sharedAgentEditSchema.extend({ id: z.string(), model: z.string() });
export const sharedAgentSummarySchema = sharedAgentViewSchema.omit({ instructions: true });
export const workspaceDetailSchema = z.object({
  workspace: workspaceViewSchema, agents: z.array(z.union([sharedAgentViewSchema, sharedAgentSummarySchema])), members: z.array(memberViewSchema),
});
export const collaborationViewSchema = z.object({
  scope: conversationScopeSchema, workspaceId: z.string().nullable(), owner: z.boolean(),
  canModerate: z.boolean(), memberModeration: z.boolean().optional(), queued: z.number().int().nonnegative(),
  readOnly: z.boolean().optional(),
  pluginRemoved: z.boolean().optional(), personalPlugin: z.boolean().optional(),
});
export const collaborationOptionsSchema = z.object({
  shared: z.boolean(), workspaces: z.boolean(), memberModeration: z.boolean(), memberAgentEditing: z.boolean(),
  defaultScope: z.enum(["private", "shared"]),
});
export const preferencesSchema = z.object({
  theme: z.enum(["dark", "light", "system"]).default("dark"),
  defaultAgentId: z.string().uuid().nullable().default(null),
  conversationDestination: conversationDestinationSchema.optional(),
});
export type Preferences = z.infer<typeof preferencesSchema>;

export interface UserView { id: string; username: string; profile?: z.infer<typeof userProfileSchema> | undefined }
export interface ConversationView {
  id: string;
  agentId: string;
  agentName: string;
  title: string;
  updatedAt: number;
  activeRunId: string | null;
  collaboration?: z.infer<typeof collaborationViewSchema> | undefined;
}
export interface ChatMessageView {
  id: string;
  role: "user" | "assistant";
  content: string;
  status: "queued" | "pending" | "complete" | "failed" | "cancelled";
  error: string | null;
  author?: string | null | undefined;
}
export type RunStatus = "queued" | "running" | "awaiting-approval" | "completed" | "failed" | "cancelled";
export type RunEvent = HarnessEvent
  | { type: "started"; assistantMessageId: string }
  | { type: "approval-required"; approvalId: string; call: ToolCall; displayName: string; expiresAt: number }
  | { type: "approval-resolved"; approvalId: string; approved: boolean; actor?: string | undefined }
  | { type: "completed" }
  | { type: "error"; message: string; cancelled: boolean; code?: string | undefined };
export interface StoredRunEvent { seq: number; event: RunEvent; createdAt: number | null }
export interface RunView {
  id: string;
  conversationId: string;
  assistantMessageId: string;
  status: RunStatus;
}
export interface ConversationDetail {
  conversation: ConversationView;
  agent: AgentDefinition | z.infer<typeof conversationAgentSchema>;
  messages: ChatMessageView[];
  activeRun: RunView | null;
}

export const organizationEmailSchema = z.string().trim().max(254).email();
export const userProfileSchema = z.object({ displayName: z.string().trim().min(1).max(200).nullable(), email: organizationEmailSchema.nullable() });
export const userViewSchema = z.object({ id: z.string(), username: z.string(), profile: userProfileSchema.optional() });
export const providerViewSchema = providerSchema.omit({ apiKey: true }).extend({
  id: z.string(), hasKey: z.boolean(), revision: z.string().optional(), verification: connectionCheckSchema.nullable().optional(),
});
export const agentViewSchema = agentSchema.extend({ id: z.string() });
export const mcpViewSchema = mcpSchema.omit({ headers: true }).extend({
  managedByPlugin: z.boolean().optional(),
  id: z.string(), headerNames: z.array(z.string()),
});
export const toolViewSchema = z.object({ name: z.string(), displayName: z.string(), description: z.string() });
export const conversationViewSchema = z.object({
  id: z.string(), agentId: z.string(), agentName: z.string(), title: z.string(),
  updatedAt: z.number(), activeRunId: z.string().nullable(), collaboration: collaborationViewSchema.optional(),
});
export const chatMessageViewSchema = z.object({
  id: z.string(), role: z.enum(["user", "assistant"]), content: z.string(),
  status: z.enum(["queued", "pending", "complete", "failed", "cancelled"]), error: z.string().nullable(),
  author: z.string().nullable().optional(),
});
export const runViewSchema = z.object({
  id: z.string(), conversationId: z.string(), assistantMessageId: z.string(),
  status: z.enum(["queued", "running", "awaiting-approval", "completed", "failed", "cancelled"]),
});
export const conversationDetailSchema = z.object({
  conversation: conversationViewSchema, agent: z.union([agentSchema, conversationAgentSchema]),
  messages: z.array(chatMessageViewSchema), activeRun: runViewSchema.nullable(),
});
const toolCallSchema = z.object({
  id: z.string(), name: z.string(), arguments: z.record(z.string(), z.unknown()),
});
export const runEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("delta"), text: z.string() }),
  z.object({
    type: z.literal("usage"),
    usage: z.object({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative() }),
  }),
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
  z.object({ type: z.literal("approval-resolved"), approvalId: z.string(), approved: z.boolean(), actor: z.string().optional() }),
  z.object({ type: z.literal("completed") }),
  z.object({ type: z.literal("error"), message: z.string(), cancelled: z.boolean(), code: z.string().optional() }),
]);
export const runSummarySchema = runViewSchema.extend({
  model: z.string(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  firstTokenAt: z.number().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  usageReports: z.number(),
  error: z.string().nullable(),
  errorCode: z.string().nullable(),
});
export type RunSummary = z.infer<typeof runSummarySchema>;
export const runTraceSchema = z.object({
  run: runSummarySchema,
  events: z.array(z.object({ seq: z.number(), createdAt: z.number().nullable(), event: runEventSchema })),
  nextCursor: z.number().nullable(),
});
export type RunTrace = z.infer<typeof runTraceSchema>;
export const readinessSchema = z.object({
  status: z.enum(["ready", "not-ready"]),
  code: z.string().nullable(),
});
export const diagnosticsSchema = z.object({
  generatedAt: z.number(),
  version: z.string(),
  nodeVersion: z.string(),
  platform: z.string(),
  schemaVersion: z.number(),
  readiness: readinessSchema,
  counts: z.object({ providers: z.number(), agents: z.number(), mcpServers: z.number(), deviceSessions: z.number(), activeRuns: z.number() }),
  limits: z.object({ concurrentRuns: z.number(), runTimeoutMinutes: z.number(), approvalTimeoutMinutes: z.number() }),
});
export const agentPackageSchema = z.object({
  format: z.literal("octopi.agent"),
  version: z.literal(1),
  agent: agentSchema.omit({ providerId: true, enabledTools: true }),
  requiredTools: z.array(z.string()),
});
