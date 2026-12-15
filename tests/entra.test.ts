import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import test from "node:test";
import { z } from "zod";
import { createApp } from "../src/server/app.ts";
import { entraRoles } from "../src/server/collaboration.ts";
import { collaborationOptionsSchema } from "../src/shared/contracts.ts";
import { account, config, password } from "./fixtures.ts";

test("Entra OIDC requires one-use PKCE, validated ID tokens, and tenant app roles without linking local accounts", async (t) => {
  const tenantId = randomUUID(), clientId = randomUUID(), objectId = randomUUID();
  const authority = `https://login.microsoftonline.com/${tenantId}`;
  const issuer = `${authority}/v2.0`;
  const origin = "https://octopi.example";
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keys = { keys: [{ ...publicKey.export({ format: "jwk" }), use: "sig", alg: "RS256", kid: "fixture" }] };
  let roles: string[] = [entraRoles.user];
  let displayName = "Alice Example";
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
        preferred_username: "alice", name: displayName, email: "alice@example.test", roles, exp: expires, iat: expires - 300 },
    ].map((value) => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
    return Response.json({
      token_type: "Bearer", access_token: "local-fixture-token",
      id_token: `${token}.${sign("RSA-SHA256", Buffer.from(token), signingKey).toString("base64url")}`,
    });
  };
  const { app, store } = await createApp({
    config: { ...config(), publicOrigin: origin, production: true, entra: { tenantId, clientId, clientSecret: "local-fixture-secret" } },
    logger: false, entraFetch: mockFetch,
  });
  t.after(() => app.close());
  const request = (cookie: string, method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url, headers: { cookie, origin }, ...(payload ? { payload } : {}) });
  const local = await account(store);
  assert.equal((await request(local.cookie, "GET", "/api/auth/me")).statusCode, 401);
  assert.equal((await request("", "POST", "/api/auth/login", { username: "alice", password })).statusCode, 403);
  const chatId = randomUUID();
  assert.equal((await app.inject("/api/auth/entra/start?email=invalid")).statusCode, 400);
  async function start(email?: string) {
    const query = new URLSearchParams({ conversation: chatId });
    if (email) query.set("email", email);
    const response = await app.inject(`/api/auth/entra/start?${query}`);
    assert.equal(response.statusCode, 302, response.body);
    const authorize = new URL(z.string().parse(response.headers.location));
    const cookie = response.cookies.find((item) => item.name === "__Host-octopi_entra_flow");
    assert.ok(cookie?.httpOnly);
    assert.equal(cookie.secure, true);
    assert.equal(cookie.path, "/");
    assert.equal(cookie.domain, undefined);
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorize.searchParams.get("login_hint"), email ?? null);
    assert.equal(authorize.searchParams.get("scope"), "openid profile email");
    challenge = authorize.searchParams.get("code_challenge");
    nonce = authorize.searchParams.get("nonce");
    const state = z.string().parse(authorize.searchParams.get("state"));
    return {
      pathname: `/api/auth/entra/callback?code=fixture-code&state=${state}`,
      cookie: `${cookie.name}=${cookie.value}`,
    };
  }
  const wrongState = await start();
  assert.equal((await request(wrongState.cookie, "GET", `${wrongState.pathname}wrong`)).statusCode, 401);
  assert.equal(tokenRequests, 0);
  assert.equal((await request(wrongState.cookie, "GET", wrongState.pathname)).statusCode, 400);
  signingKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const invalidSignature = await start();
  assert.equal((await request(invalidSignature.cookie, "GET", invalidSignature.pathname)).statusCode, 401);
  signingKey = privateKey;
  const flow = await start("hint+other@example.test");
  assert.equal((await request(flow.cookie.replace("__Host-", ""), "GET", flow.pathname)).statusCode, 400);
  const signedIn = await request(flow.cookie, "GET", flow.pathname);
  assert.equal(signedIn.statusCode, 302, signedIn.body);
  assert.equal(signedIn.headers.location, `/?conversation=${chatId}`);
  const clearedFlow = signedIn.cookies.find((item) => item.name === "__Host-octopi_entra_flow");
  assert.equal(clearedFlow?.value, "");
  assert.equal(clearedFlow.secure, true);
  assert.equal(clearedFlow.path, "/");
  assert.equal(clearedFlow.domain, undefined);
  const session = signedIn.cookies.find((item) => item.name === "__Host-octopi_session");
  assert.ok(session?.httpOnly);
  assert.equal(session.secure, true);
  assert.equal(session.path, "/");
  assert.equal(session.domain, undefined);
  assert.equal(session.expires?.getTime(), expires * 1_000);
  const cookie = `${session.name}=${session.value}`;
  const identity = store.getSession(session.value, tenantId);
  assert.ok(identity && identity.id !== local.user.id);
  const me = await request(cookie, "GET", "/api/auth/me");
  assert.deepEqual(me.json().user.profile, { displayName: "Alice Example", email: "alice@example.test" });
  assert.equal((await request(cookie.replace("__Host-", ""), "GET", "/api/auth/me")).statusCode, 401);
  assert.equal((await request(cookie, "POST", "/api/workspaces", { name: "Denied" })).statusCode, 403);
  roles = [entraRoles.user, entraRoles.collaborate];
  displayName = "Alice Updated";
  const permitted = await start();
  const upgraded = await request(permitted.cookie, "GET", permitted.pathname);
  assert.equal(upgraded.statusCode, 302);
  const granted = upgraded.cookies.find((item) => item.name === session.name);
  assert.ok(granted);
  const grantedCookie = `${granted.name}=${granted.value}`;
  const updatedUser = (await request(grantedCookie, "GET", "/api/auth/me")).json().user;
  assert.equal(updatedUser.id, identity.id);
  assert.equal(updatedUser.profile.displayName, "Alice Updated");
  assert.equal((await request(cookie, "GET", "/api/auth/me")).statusCode, 401);
  const index = await request(grantedCookie, "GET", "/api/conversations");
  assert.equal(z.object({ collaboration: collaborationOptionsSchema }).parse(index.json()).collaboration.workspaces, true);
  assert.equal((await request(grantedCookie, "POST", "/api/workspaces", { name: "Allowed" })).statusCode, 201);
  roles = [];
  const revoked = await start();
  assert.equal((await request(revoked.cookie, "GET", revoked.pathname)).statusCode, 403);
  assert.equal((await request(grantedCookie, "GET", "/api/auth/me")).statusCode, 401);
  roles = [entraRoles.user, entraRoles.collaborate];
  const restored = await start();
  const restoredSignIn = await request(restored.cookie, "GET", restored.pathname);
  assert.equal(restoredSignIn.statusCode, 302);
  assert.equal((await request(grantedCookie, "GET", "/api/auth/me")).statusCode, 401);
  const restoredSession = restoredSignIn.cookies.find((item) => item.name === session.name);
  assert.ok(restoredSession);
  const restoredCookie = `${restoredSession.name}=${restoredSession.value}`;
  const logout = await request(restoredCookie, "POST", "/api/auth/logout");
  assert.equal(logout.statusCode, 204);
  const clearedSession = logout.cookies.find((item) => item.name === session.name);
  assert.equal(clearedSession?.value, "");
  assert.equal(clearedSession.secure, true);
  assert.equal(clearedSession.path, "/");
  assert.equal(clearedSession.domain, undefined);
  assert.equal((await request(restoredCookie, "GET", "/api/auth/me")).statusCode, 401);
});
