import { createRemoteJWKSet, jwtVerify } from "jose";
import type { FastifyRequest } from "fastify";
import type { Configuration } from "./config.ts";
import { operatorUrl } from "./config.ts";

export interface Principal { issuer: string; subject: string }
export class HttpError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}
export type Authenticate = (request: FastifyRequest) => Promise<Principal>;

export function bearer(request: Pick<FastifyRequest, "headers">): string {
  const header = request.headers.authorization;
  if (!header || !/^Bearer [^\s]+$/i.test(header)) throw new HttpError(401, "A bearer token is required");
  return header.slice(7);
}

export async function oidcAuthentication(config: Pick<Configuration, "issuer" | "audience"> & { jwksUri?: string | undefined }): Promise<Authenticate> {
  const issuer = operatorUrl(config.issuer);
  let jwksUri = config.jwksUri;
  if (!jwksUri) {
    const response = await fetch(`${issuer.href.replace(/\/$/, "")}/.well-known/openid-configuration`, {
      redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("OIDC discovery failed");
    const metadata: unknown = await response.json();
    if (!metadata || typeof metadata !== "object" || !("issuer" in metadata) ||
        metadata.issuer !== config.issuer || !("jwks_uri" in metadata) || typeof metadata.jwks_uri !== "string") {
      throw new Error("Invalid OIDC metadata");
    }
    jwksUri = metadata.jwks_uri;
  }
  const jwksUrl = operatorUrl(jwksUri);
  if (jwksUrl.protocol !== "https:" && issuer.protocol === "https:") throw new Error("Insecure JWKS URL");
  const keys = createRemoteJWKSet(jwksUrl, { timeoutDuration: 10_000 });
  return async (request) => {
    const token = bearer(request);
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: config.issuer, audience: config.audience,
        algorithms: ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"],
        requiredClaims: ["sub", "exp", "iat"],
      });
      if (!payload.sub?.trim() || !payload.iss) throw new Error("Missing subject");
      return { issuer: payload.iss, subject: payload.sub };
    } catch {
      throw new HttpError(401, "Invalid access token");
    }
  };
}
