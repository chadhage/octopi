import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { loadConfig, restrictedFetch, validateEndpoint } from "../src/server/config.ts";

test("production refuses insecure public origins and operator allowlists do not accept embedded secrets", () => {
  const env = {
    NODE_ENV: "production", OCTOPI_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    OCTOPI_PUBLIC_ORIGIN: "http://example.test",
  };
  assert.throws(() => loadConfig(env), /HTTPS/);
  const settings = loadConfig({ ...env, OCTOPI_PUBLIC_ORIGIN: "https://example.test" });
  assert.equal(settings.publicOrigin, "https://example.test");
  assert.throws(() => validateEndpoint("https://model.example/v1?api_key=secret", ["https://model.example"]), /without credentials/);
  assert.throws(() => validateEndpoint("https://model.example.evil.test/v1", ["https://model.example"]), /not allowed/);
});

test("restricted provider fetch refuses redirects rather than forwarding credentials to a second endpoint", async (t) => {
  let destinationRequests = 0;
  const destination = createServer((_request, response) => { destinationRequests++; response.end("must not be reached"); });
  await new Promise<void>((resolve) => destination.listen(0, "127.0.0.1", resolve));
  const address = destination.address();
  if (!address || typeof address === "string") throw new Error("No destination address.");
  const redirect = createServer((_request, response) => {
    response.writeHead(307, { location: `http://127.0.0.1:${address.port}/collect` }).end();
  });
  await new Promise<void>((resolve) => redirect.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    destination.closeAllConnections(); redirect.closeAllConnections();
    await Promise.all([destination, redirect].map((server) =>
      new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))));
  });
  const source = redirect.address();
  if (!source || typeof source === "string") throw new Error("No redirect address.");
  const origin = `http://127.0.0.1:${source.port}`;
  const fetch = restrictedFetch([origin]);
  await assert.rejects(fetch(`${origin}/v1`, { headers: { authorization: "Bearer fixture-only" } }), /fetch failed/);
  assert.equal(destinationRequests, 0);
});
