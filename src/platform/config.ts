import { z } from "zod";

export type Environment = Record<string, string | undefined>;
export const services = ["composition", "workspace", "execution", "gateway", "worker"] as const;
export type Service = typeof services[number];

export function required(env: Environment, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`Missing ${key}`);
  return value;
}

export function operatorUrl(value: string): URL {
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error("Expected an operator-configured HTTP(S) URL without credentials or fragment");
  }
  return url;
}

export function configuration(env: Environment = process.env) {
  const service = z.enum(services).parse(env.SERVICE);
  const issuer = required(env, "OIDC_ISSUER");
  operatorUrl(issuer);
  return {
    service,
    issuer,
    audience: required(env, "OIDC_AUDIENCE"),
    jwksUri: env.OIDC_JWKS_URI ? operatorUrl(env.OIDC_JWKS_URI).href : undefined,
    clientId: required(env, "OIDC_CLIENT_ID"),
    scope: required(env, "OIDC_SCOPE"),
    port: z.coerce.number().int().min(1).max(65535).parse(env.PORT ??
      ({ composition: 3001, workspace: 3002, execution: 3003, gateway: 3000, worker: 3004 }[service])),
    host: env.HOST ?? "0.0.0.0",
    workspaceUrl: operatorUrl(env.WORKSPACE_URL ?? "http://127.0.0.1:3002").href,
    executionUrl: operatorUrl(env.EXECUTION_URL ?? "http://127.0.0.1:3003").href,
    compositionUrl: operatorUrl(env.COMPOSITION_URL ?? "http://127.0.0.1:3001").href,
    webOrigin: env.WEB_ORIGIN ? new URL(env.WEB_ORIGIN).origin : undefined,
  };
}
export type Configuration = ReturnType<typeof configuration>;

export function databaseUrl(service: Service, env: Environment = process.env): string {
  if (service === "workspace") return required(env, "WORKSPACE_DATABASE_URL");
  if (service === "execution" || service === "worker") return required(env, "EXECUTION_DATABASE_URL");
  throw new Error("This service does not own a database");
}

/** SDK redirects must never forward operator credentials to an unconfigured origin. */
export function originFetch(baseUrl: string, implementation: typeof fetch = globalThis.fetch): typeof fetch {
  const origin = operatorUrl(baseUrl).origin;
  return (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (new URL(url).origin !== origin) throw new Error("Outbound origin is not configured");
    return implementation(input, { ...init, redirect: "error" });
  };
}
