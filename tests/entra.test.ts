import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import test from "node:test";
import { z } from "zod";
import { createApp } from "../src/server/app.ts";
import { entraRoles } from "../src/server/collaboration.ts";
import { collaborationOptionsSchema } from "../src/shared/contracts.ts";
import { account, config, origin, password, request } from "./fixtures.ts";

test("Entra OIDC requires one-use PKCE, validated ID tokens, and tenant app roles without linking local accounts", async (t) => {
  const tenantId = randomUUID(), clientId = randomUUID(), objectId = randomUUID();
  const authority = `https://login.microsoftonline.com/${tenantId}`;
  const issuer = `${authority}/v2.0`;
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keys = { keys: [{ ...publicKey.export({ format: "jwk" }), use: "sig", alg: "RS256", kid: "fixture" }] };
  let roles: string[] = [entraRoles.user];
  let nonce: string | null = null;
  let challenge: string | null = null;
  let signingKey = privateKey;
  let tokenRequests = 0;
  const expires = Math.floor(Date.now() / 1_000) + 300;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === `${issuer}/.well-known/openid-configuration`) return Response.json({
      issuer, authorization_endpoint: `${authority}/oauth2/v2.0/authorize`,
      token_endpoint: `${authority}/oauth2/v2.0/token`, jwks_uri: `${authority}/discovery/v2.0/keys`,
      response_types_supported: ["code"], subject_types_supported: ["pairwise"],
      id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"],
    });
    if (url === `${authority}/discovery/v2.0/keys`) return Response.json(keys);
    assert.equal(url, `${authority}/oauth2/v2.0/token`);
    tokenRequests++;
    const body = new URLSearchParams(String(init?.body));
    assert.equal(body.get("grant_type"), "authorization_code");
    assert.equal(body.get("client_id"), clientId);
    assert.equal(body.get("redirect_uri"), `${origin}/api/auth/entra/callback`);
    assert.equal(createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url"), challenge);
    const token = [
      { alg: "RS256", kid: "fixture" },
      { iss: issuer, aud: clientId, sub: "fixture-subject", tid: tenantId, oid: objectId, nonce,
        preferred_username: "alice", roles, exp: expires, iat: expires - 300 },
    ].map((value) => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
    return Response.json({
      token_type: "Bearer", access_token: "local-fixture-token",
      id_token: `${token}.${sign("RSA-SHA256", Buffer.from(token), signingKey).toString("base64url")}`,
    });
  };
  const { app, store } = await createApp({
    config: { ...config(), entra: { tenantId, clientId, clientSecret: "local-fixture-secret" } },
    logger: false, entraFetch: mockFetch,
  });
  t.after(() => app.close());
  const local = await account(store);
  assert.equal((await request(app, local.cookie, "GET", "/api/auth/me")).statusCode, 401);
  assert.equal((await request(app, "", "POST", "/api/auth/login", { username: "alice", password })).statusCode, 403);
  const chatId = randomUUID();
  async function start() {
    const response = await app.inject(`/api/auth/entra/start?conversation=${chatId}`);
    assert.equal(response.statusCode, 302, response.body);
    const authorize = new URL(z.string().parse(response.headers.location));
    const cookie = response.cookies.find((item) => item.name === "octopi_entra_flow");
    assert.ok(cookie?.httpOnly);
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    challenge = authorize.searchParams.get("code_challenge");
    nonce = authorize.searchParams.get("nonce");
    const state = z.string().parse(authorize.searchParams.get("state"));
    return {
      pathname: `/api/auth/entra/callback?code=fixture-code&state=${state}`,
      cookie: `octopi_entra_flow=${cookie.value}`,
    };
  }
  const wrongState = await start();
  assert.equal((await request(app, wrongState.cookie, "GET", `${wrongState.pathname}wrong`)).statusCode, 401);
  assert.equal(tokenRequests, 0);
  assert.equal((await request(app, wrongState.cookie, "GET", wrongState.pathname)).statusCode, 400);
  signingKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const invalidSignature = await start();
  assert.equal((await request(app, invalidSignature.cookie, "GET", invalidSignature.pathname)).statusCode, 401);
  signingKey = privateKey;
  const flow = await start();
  const signedIn = await request(app, flow.cookie, "GET", flow.pathname);
  assert.equal(signedIn.statusCode, 302, signedIn.body);
  assert.equal(signedIn.headers.location, `/?conversation=${chatId}`);
  const session = signedIn.cookies.find((item) => item.name === "octopi_session");
  assert.ok(session?.httpOnly);
  assert.equal(session.expires?.getTime(), expires * 1_000);
  const cookie = `octopi_session=${session.value}`;
  const identity = store.getSession(session.value, tenantId);
  assert.ok(identity && identity.id !== local.user.id);
  assert.equal((await request(app, cookie, "POST", "/api/workspaces", { name: "Denied" })).statusCode, 403);
  roles = [entraRoles.user, entraRoles.collaborate];
  const permitted = await start();
  assert.equal((await request(app, permitted.cookie, "GET", permitted.pathname)).statusCode, 302);
  const index = await request(app, cookie, "GET", "/api/conversations");
  assert.equal(z.object({ collaboration: collaborationOptionsSchema }).parse(index.json()).collaboration.workspaces, true);
  assert.equal((await request(app, cookie, "POST", "/api/workspaces", { name: "Allowed" })).statusCode, 201);
  roles = [];
  const revoked = await start();
  assert.equal((await request(app, revoked.cookie, "GET", revoked.pathname)).statusCode, 403);
  assert.equal((await request(app, cookie, "GET", "/api/auth/me")).statusCode, 401);
});
