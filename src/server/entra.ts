import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import * as oidc from "openid-client";
import { z } from "zod";
import { entraRoles } from "./collaboration.ts";
import { restrictedFetch } from "./config.ts";
import type { ServerConfig } from "./config.ts";
import { sessionHash } from "./crypto.ts";
import { HttpError } from "./errors.ts";
import type { Store } from "./store.ts";
import { entraFlowCookieFor, sessionCookieFor } from "./auth-cookies.ts";
import { organizationEmailSchema, userProfileSchema } from "../shared/contracts.ts";

const path = "/api/auth/entra";
const claimsSchema = z.object({
  tid: z.string().uuid().transform((value) => value.toLowerCase()),
  oid: z.string().uuid().transform((value) => value.toLowerCase()),
  exp: z.number().int(), preferred_username: z.string().trim().min(1).optional(),
  name: z.unknown(), email: z.unknown(),
  roles: z.array(z.string()).default([]),
});
const flowSchema = z.object({ state: z.string(), nonce: z.string(), verifier: z.string(), returnTo: z.string() });
type Claims = z.infer<typeof claimsSchema>;

function provision(store: Store, claims: Claims) {
  const displayName = userProfileSchema.shape.displayName.safeParse(claims.name).data ?? null;
  const email = organizationEmailSchema.safeParse(claims.email).data ?? null;
  const profile = displayName || email ? JSON.stringify({ displayName, email }) : null;
  return store.transaction(() => {
    const row = store.db.prepare("SELECT user_id AS id,roles FROM entra_identities WHERE tenant_id=? AND object_id=?")
      .get(claims.tid, claims.oid);
    if (row) {
      const id = z.string().parse(row.id);
      const previous = new Set(z.array(z.string()).parse(JSON.parse(z.string().parse(row.roles))));
      const current = new Set(claims.roles);
      if (previous.size !== current.size || [...current].some((role) => !previous.has(role))) {
        store.db.prepare("DELETE FROM sessions WHERE user_id=?").run(id);
      }
      store.db.prepare("UPDATE entra_identities SET roles=?,profile=? WHERE user_id=?")
        .run(JSON.stringify(claims.roles), claims.roles.includes(entraRoles.user) ? profile : null, id);
      return store.getUser(id);
    }
    if (!claims.roles.includes(entraRoles.user)) throw new HttpError(403, "Your Entra account is not assigned the Octopi.User role.");
    const preferred = claims.preferred_username?.slice(0, 80);
    const username = preferred && !store.findUser(preferred) ? preferred : `entra-${randomUUID()}`;
    const user = store.createUser(username, "entra-only");
    store.db.prepare("INSERT INTO entra_identities(user_id,tenant_id,object_id,roles,profile) VALUES (?,?,?,?,?)")
      .run(user.id, claims.tid, claims.oid, JSON.stringify(claims.roles), profile);
    return user;
  });
}

export function registerEntra(app: FastifyInstance, store: Store, config: ServerConfig, fetch?: typeof globalThis.fetch) {
  const entra = config.entra;
  if (!entra) return;
  const { name: cookie, options: cookieOptions } = entraFlowCookieFor(config.publicOrigin);
  const sessionCookie = sessionCookieFor(config.publicOrigin);
  const authority = "https://login.microsoftonline.com";
  const issuer = new URL(`/${entra.tenantId}/v2.0`, authority);
  const redirect = new URL(`${path}/callback`, config.publicOrigin);
  const entraFetch = restrictedFetch([authority], fetch);
  let discovery: Promise<oidc.Configuration> | undefined;
  const configuration = () => discovery ??= oidc.discovery(issuer, entra.clientId, {
    client_secret: entra.clientSecret, id_token_signed_response_alg: "RS256",
  }, oidc.ClientSecretPost(entra.clientSecret), {
    execute: [oidc.enableNonRepudiationChecks],
    [oidc.customFetch]: (url, { body, ...init }) => entraFetch(url, {
      ...init, body: body instanceof Uint8Array ? Uint8Array.from(body) : body ?? null,
    }),
  }).catch((error: unknown) => { discovery = undefined; throw error; });

  app.get(`${path}/start`, { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
    const { conversation, email } = z.object({
      conversation: z.string().uuid().optional(), email: organizationEmailSchema.optional(),
    }).parse(request.query);
    const provider = await configuration().catch((error: unknown) => {
      request.log.warn({ error: error instanceof Error ? error.name : "Unknown error" }, "Entra discovery failed");
      throw new HttpError(503, "Microsoft Entra sign-in is temporarily unavailable.");
    });
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomPKCECodeVerifier();
    const challenge = await oidc.calculatePKCECodeChallenge(verifier);
    const returnTo = conversation ? `/?conversation=${conversation}` : "/";
    const now = Date.now();
    const flow = randomBytes(32).toString("base64url");
    store.db.prepare("DELETE FROM entra_sign_ins WHERE expires_at<=? OR id=?")
      .run(now, sessionHash(request.cookies[cookie] ?? ""));
    store.db.prepare("INSERT INTO entra_sign_ins VALUES (?,?,?,?,?,?)")
      .run(sessionHash(flow), state, nonce, verifier, returnTo, now + 600_000);
    reply.setCookie(cookie, flow, { ...cookieOptions, maxAge: 600 });
    return reply.redirect(oidc.buildAuthorizationUrl(provider, {
      redirect_uri: redirect.href, scope: "openid profile email", state, nonce,
      ...(email ? { login_hint: email } : {}),
      code_challenge: challenge, code_challenge_method: "S256", response_mode: "query",
    }).href);
  });

  app.get(`${path}/callback`, { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
    reply.clearCookie(cookie, cookieOptions);
    const row = store.db.prepare(`DELETE FROM entra_sign_ins WHERE id=? AND expires_at>?
      RETURNING state,nonce,verifier,return_to AS returnTo`).get(sessionHash(request.cookies[cookie] ?? ""), Date.now());
    if (!row) throw new HttpError(400, "The sign-in request expired or was already used. Return to Octopi and try again.");
    const flow = flowSchema.parse(row);
    const callback = new URL(redirect);
    const query = request.url.indexOf("?");
    if (query !== -1) callback.search = request.url.slice(query);
    let claims: Claims;
    try {
      const tokens = await oidc.authorizationCodeGrant(await configuration(), callback, {
        expectedState: flow.state, expectedNonce: flow.nonce, pkceCodeVerifier: flow.verifier,
      });
      claims = claimsSchema.parse(tokens.claims());
      if (claims.tid !== entra.tenantId) throw new Error("Unexpected Entra tenant.");
    } catch (error) {
      request.log.warn({ error: error instanceof Error ? error.name : "Unknown error" }, "Entra callback validation failed");
      throw new HttpError(401, "Microsoft Entra sign-in could not be verified. Return to Octopi and try again.");
    }
    const user = provision(store, claims);
    if (!claims.roles.includes(entraRoles.user)) throw new HttpError(403, "Your Entra account is not assigned the Octopi.User role.");
    const session = store.createSession(user.id, request.headers["user-agent"] ?? "Entra sign-in", claims.exp * 1_000);
    const previous = request.cookies[sessionCookie.name];
    const authenticated = previous && store.getSession(previous, entra.tenantId);
    if (authenticated) store.deleteSession(authenticated.id, authenticated.sessionId);
    reply.setCookie(sessionCookie.name, session.token, { ...sessionCookie.options, expires: new Date(session.expiresAt) });
    return reply.redirect(flow.returnTo);
  });
}
