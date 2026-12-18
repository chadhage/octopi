import { z } from "zod";

export const agentInput = z.strictObject({
  name: z.string().trim().min(1).max(80),
  description: z.string().max(500).default(""),
  instructions: z.string().trim().min(1).max(32_000),
  model: z.string().trim().min(1).max(200),
  provider: z.enum(["openai", "anthropic"]),
  maxSteps: z.number().int().min(1).max(32).default(8),
  enabledTools: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).max(128).default([]),
});
export type PlatformAgent = z.infer<typeof agentInput> & { id: string };

export const featureSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  name: z.string().min(1),
  version: z.literal(1),
  module: z.string().startsWith("/features/"),
  api: z.string().startsWith("/api/"),
});
export const compositionSchema = z.strictObject({
  version: z.literal(1),
  identity: z.object({ authority: z.url(), clientId: z.string().min(1), scope: z.string().min(1) }),
  features: z.array(featureSchema),
});

export interface FeatureContext {
  api: string;
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
}
export interface FeatureModule {
  mount: (element: HTMLElement, context: FeatureContext) => void | (() => void);
}

export const turnInput = z.strictObject({
  input: z.string().trim().min(1).max(32_000),
  requestId: z.string().uuid(),
});
