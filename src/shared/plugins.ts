import { z } from "zod";
import { agentSchema, mcpSchema } from "./contracts.ts";

const key = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const name = agentSchema.shape.name;
const instructions = agentSchema.shape.instructions;
const tools = agentSchema.shape.enabledTools;
const endpoint = mcpSchema.shape.url.refine((value) => {
  const url = URL.parse(value);
  return !!url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}, "Use an HTTP(S) endpoint without credentials, queries or fragments.");
export const maxPluginBytes = 128 * 1024;
export const pluginManifestSchema = z.strictObject({
  format: z.literal("octopi.plugin.v1"),
  id: key,
  version: z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/),
  name,
  description: agentSchema.shape.description,
  skills: z.array(z.strictObject({ id: key, name, instructions })).max(16).default([]),
  agents: z.array(z.strictObject({
    id: key, name, instructions, skills: z.array(key).max(16).default([]),
  })).max(16).default([]),
  connections: z.array(z.strictObject({
    id: key, name, url: endpoint,
    tools: z.array(z.string().trim().min(1).max(128)).max(32).default([]),
  })).max(8).default([]),
  tools,
}).superRefine((manifest, ctx) => {
  const { skills, agents, connections, tools: local } = manifest;
  if (!skills.length && !agents.length && !connections.length && !local.length) {
    ctx.addIssue({ code: "custom", message: "Include at least one plugin capability." });
  }
  for (const [field, entries] of Object.entries({ skills, agents, connections })) {
    if (new Set(entries.map(({ id }) => id)).size !== entries.length) {
      ctx.addIssue({ code: "custom", path: [field], message: "Capability IDs must be unique within their type." });
    }
  }
  if (new Set(local).size + connections.reduce((n, item) => n + new Set(item.tools).size, 0) > 128) {
    ctx.addIssue({ code: "custom", path: ["tools"], message: "A plugin may declare at most 128 tools." });
  }
  const skillById = new Map(skills.map((skill) => [skill.id, skill]));
  for (const agent of agents) {
    const selected = agent.skills.map((id) => skillById.get(id));
    if (selected.some((skill) => !skill) || new Set(agent.skills).size !== agent.skills.length) {
      ctx.addIssue({ code: "custom", path: ["agents"], message: `${agent.name} must reference distinct packaged skills.` });
    } else if (pluginInstructions(agent.instructions, selected.flatMap((skill) => skill ? [skill] : [])).length > 32_000) {
      ctx.addIssue({ code: "custom", path: ["agents"], message: `${agent.name} and its skills exceed the instruction limit.` });
    }
  }
});

export function pluginInstructions(base: string, skills: { name: string; instructions: string }[]) {
  return [base, ...skills.map((skill) => `Skill: ${skill.name}\n${skill.instructions}`)].join("\n\n");
}

export const pluginCatalogSchema = z.array(pluginManifestSchema).max(32).refine(
  (items) => new Set(items.map(({ id }) => id)).size === items.length, "Catalog plugin IDs must be unique.",
);
export const pluginInstallationSchema = z.object({
  id: z.string().uuid(), manifest: pluginManifestSchema,
});
export const pluginIndexSchema = z.object({
  catalog: pluginCatalogSchema, installed: z.array(pluginInstallationSchema),
});
export const pluginLaunchSchema = z.strictObject({
  kind: z.enum(["skill", "agent"]), capabilityId: key, providerId: z.string().uuid(),
});
export type PluginManifest = z.infer<typeof pluginManifestSchema>;
export type PluginLaunch = z.infer<typeof pluginLaunchSchema>;
