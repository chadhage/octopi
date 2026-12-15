import { resolve } from "node:path";
import { z } from "zod";
import { parseEncryptionKey } from "./crypto.ts";
import { isolatedToolsSchema } from "./tool-runner.ts";
import type { IsolatedToolDefinition } from "./tool-runner.ts";
import { pluginCatalogSchema } from "../shared/plugins.ts";
import type { PluginManifest } from "../shared/plugins.ts";

export interface ServerConfig {
  host: string;
  port: number;
  publicOrigin: string;
  database: string;
  encryptionKey: Buffer;
  allowedOrigins: string[];
  production: boolean;
  trustProxy: string | false;
  staticDirectory: string;
  copilotDirectory: string;
  instanceId?: string;
  collaboration?: CollaborationConfig;
  isolatedTools?: IsolatedToolDefinition[];
  pluginCatalog?: PluginManifest[];
  entra?: { tenantId: string; clientId: string; clientSecret: string };
}

const collaborationConfigSchema = z.object({
  scopes: z.array(z.enum(["shared", "workspace"])).default(["shared", "workspace"]),
  defaultScope: z.enum(["private", "shared"]).default("private"),
  memberModeration: z.boolean().default(true),
  memberAgentEditing: z.boolean().default(true),
  defaultMemberModeration: z.boolean().default(false),
  defaultMemberAgentEditing: z.boolean().default(false),
}).strict().refine((p) => p.defaultScope === "private" || p.scopes.includes("shared"),
  "Shared conversations must be allowed to make them the default.");
export type CollaborationConfig = z.infer<typeof collaborationConfigSchema>;
export const defaultCollaborationConfig = collaborationConfigSchema.parse({});
export const instanceIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "Use a lower-case tenant ID (letters, digits and hyphens).");

function origin(value: string): string {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
    url.search || url.hash || url.pathname !== "/") {
    throw new Error(`Expected an HTTP(S) origin without a path or credentials: ${value}`);
  }
  return url.origin;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const production = env.NODE_ENV === "production";
  const publicOrigin = origin(env.OCTOPI_PUBLIC_ORIGIN ?? "http://localhost:3000");
  if (production && !publicOrigin.startsWith("https://")) {
    throw new Error("Production requires an HTTPS OCTOPI_PUBLIC_ORIGIN.");
  }
  const database = env.OCTOPI_DATABASE ? resolve(env.OCTOPI_DATABASE) : resolve("data", "octopi.sqlite");
  const instanceId = instanceIdSchema.optional().parse(env.OCTOPI_INSTANCE_ID);
  if (instanceId && (!production || !env.OCTOPI_DATABASE)) {
    throw new Error("Tenant instances require production HTTPS configuration and an explicit OCTOPI_DATABASE.");
  }
  const authMode = z.enum(["standalone", "entra"]).parse(env.OCTOPI_AUTH_MODE ?? "standalone");
  if (authMode === "entra" && !publicOrigin.startsWith("https://") &&
    !["localhost", "127.0.0.1"].includes(new URL(publicOrigin).hostname)) {
    throw new Error("Entra sign-in requires HTTPS except on loopback.");
  }
  return {
    host: env.OCTOPI_HOST ?? "127.0.0.1",
    port: z.coerce.number().int().min(1).max(65_535).parse(env.OCTOPI_PORT ?? 3000),
    publicOrigin,
    database,
    encryptionKey: parseEncryptionKey(env.OCTOPI_ENCRYPTION_KEY ?? ""),
    allowedOrigins: (env.OCTOPI_ALLOWED_ORIGINS ??
      "https://api.openai.com,https://api.anthropic.com,https://api.x.ai")
      .split(",").filter(Boolean).map((value) => origin(value.trim())),
    production,
    trustProxy: env.OCTOPI_TRUST_PROXY || false,
    staticDirectory: resolve("dist", "client"),
    copilotDirectory: resolve(database, "..", "copilot"),
    ...(instanceId ? { instanceId } : {}),
    ...(env.OCTOPI_ISOLATED_TOOLS !== undefined ? {
      isolatedTools: isolatedToolsSchema.parse(JSON.parse(env.OCTOPI_ISOLATED_TOOLS)),
    } : {}),
    ...(env.OCTOPI_PLUGIN_CATALOG !== undefined ? {
      pluginCatalog: pluginCatalogSchema.parse(JSON.parse(env.OCTOPI_PLUGIN_CATALOG)),
    } : {}),
    ...(env.OCTOPI_COLLABORATION_POLICY ? {
      collaboration: collaborationConfigSchema.parse(JSON.parse(env.OCTOPI_COLLABORATION_POLICY)),
    } : {}),
    ...(authMode === "entra" ? { entra: z.object({
      tenantId: z.string().uuid().transform((value) => value.toLowerCase()),
      clientId: z.string().uuid(), clientSecret: z.string().min(1),
    }).parse({
      tenantId: env.OCTOPI_ENTRA_TENANT_ID, clientId: env.OCTOPI_ENTRA_CLIENT_ID,
      clientSecret: env.OCTOPI_ENTRA_CLIENT_SECRET,
    }) } : {}),
  };
}

export function validateEndpoint(value: string, allowedOrigins: readonly string[]): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("A valid API URL is required."); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Endpoints must be HTTP(S) URLs without credentials, query strings, or fragments.");
  }
  if (!allowedOrigins.includes(url.origin)) {
    throw new Error("Endpoint origin is not allowed. The server operator must add it to OCTOPI_ALLOWED_ORIGINS.");
  }
  return url;
}

export function restrictedFetch(allowedOrigins: readonly string[], implementation = globalThis.fetch): typeof fetch {
  return (input, init) => {
    const value = input instanceof Request ? input.url : input.toString();
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
      !allowedOrigins.includes(url.origin)) {
      throw new Error("Outbound request blocked by the server's endpoint policy.");
    }
    return implementation(input, { ...init, redirect: "error" });
  };
}
