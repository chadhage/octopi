import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { Store } from "../src/server/store.ts";
import { verifyPassword } from "../src/server/crypto.ts";
import { collectSetupPassword } from "../src/server/setup.ts";
import { password } from "./fixtures.ts";

test("interactive setup retries short and mismatched passwords without echoing them", async () => {
  const minimumPassword = "x".repeat(12);
  const acceptedPassword = "y".repeat(12);
  const answers = [minimumPassword.slice(1), minimumPassword, "does-not-match", acceptedPassword, acceptedPassword];
  const messages: string[] = [];
  let prompts = 0;
  const result = await collectSetupPassword(undefined, async () => {
    prompts++;
    const answer = answers.shift();
    if (answer === undefined) throw new Error("Unexpected password prompt.");
    return answer;
  }, (message) => messages.push(message));
  assert.equal(result, acceptedPassword);
  assert.equal(prompts, 5);
  assert.equal(messages.length, 2);
  assert.match(messages[0] ?? "", /at least 12 characters/);
  assert.match(messages[1] ?? "", /do not match/);
  assert.ok(!messages.join("\n").includes(minimumPassword));
  assert.ok(!messages.join("\n").includes(acceptedPassword));
});

test("password prompt cancellation exits rather than retrying", async () => {
  let prompts = 0;
  await assert.rejects(collectSetupPassword(undefined, async () => {
    prompts++;
    throw new Error("Setup cancelled.");
  }), /Setup cancelled/);
  assert.equal(prompts, 1);
});

test("invalid unattended passwords fail clearly without creating configuration or accounts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "octopi-invalid-setup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "test.sqlite");
  const env: NodeJS.ProcessEnv = {
    ...process.env, NODE_ENV: "test", OCTOPI_SETUP_PASSWORD: "short", OCTOPI_DATABASE: database,
  };
  delete env.OCTOPI_ENCRYPTION_KEY;
  const result = spawnSync(process.execPath, [resolve("src", "server", "setup.ts"), "--username", "test-admin"], {
    cwd: directory, env, encoding: "utf8", timeout: 10_000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Password must contain at least 12 characters/);
  assert.doesNotMatch(result.stderr, /"too_small"|"origin"|"path"/);
  assert.equal(existsSync(join(directory, ".env")), false);
  assert.equal(existsSync(database), false);
});

test("starting before setup reports the configuration error without an uncaught stack trace", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "octopi-unconfigured-start-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test" };
  for (const name of Object.keys(env)) if (name.startsWith("OCTOPI_")) delete env[name];
  const result = spawnSync(process.execPath, [resolve("src", "server", "index.ts")], {
    cwd: directory, env, encoding: "utf8", timeout: 10_000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Octopi could not start: .*OCTOPI_ENCRYPTION_KEY.*Run npm run setup/);
  assert.doesNotMatch(result.stderr, /at parseEncryptionKey|at loadConfig|file:\/\//);
});

test("setup persists a real account without printing its password and subsequent setup retains the encryption key", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "octopi-setup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "data", "test.sqlite");
  const env: NodeJS.ProcessEnv = {
    ...process.env, NODE_ENV: "test", OCTOPI_SETUP_PASSWORD: password,
    OCTOPI_DATABASE: database, OCTOPI_PUBLIC_ORIGIN: "http://localhost:3000",
  };
  delete env.OCTOPI_ENCRYPTION_KEY;
  const setup = resolve("src", "server", "setup.ts");
  const first = spawnSync(process.execPath, [setup, "--username", "test-admin"], { cwd: directory, env, encoding: "utf8" });
  assert.equal(first.status, 0, first.stderr);
  assert.ok(!first.stdout.includes(password));
  const contents = await readFile(join(directory, ".env"), "utf8");
  assert.ok(!contents.includes(password));
  const match = contents.match(/^OCTOPI_ENCRYPTION_KEY=(.+)$/m);
  assert.ok(match?.[1]);
  const key = Buffer.from(match[1], "base64");
  const second = spawnSync(process.execPath, [setup, "--username", "test-user"], { cwd: directory, env, encoding: "utf8" });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(await readFile(join(directory, ".env"), "utf8"), contents);
  const store = new Store(database, key);
  try {
    const user = store.findUser("test-admin");
    assert.ok(user);
    assert.equal(await verifyPassword(password, user.passwordHash), true);
    assert.ok(store.findUser("test-user"));
  } finally { store.close(); }
  assert.throws(() => new Store(database, randomBytes(32)), /Could not unlock/);
});

test("container-style setup uses the supplied key without trying to write an environment file", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "octopi-container-setup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = randomBytes(32);
  const database = join(directory, "test.sqlite");
  const result = spawnSync(process.execPath, [resolve("src", "server", "setup.ts"), "--username", "operator"], {
    cwd: directory, encoding: "utf8",
    env: { ...process.env, NODE_ENV: "production", OCTOPI_SETUP_PASSWORD: password,
      OCTOPI_ENCRYPTION_KEY: key.toString("base64"), OCTOPI_DATABASE: database,
      OCTOPI_PUBLIC_ORIGIN: "https://octopi.example" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(directory, ".env")), false);
  const store = new Store(database, key);
  try { assert.ok(store.findUser("operator")); } finally { store.close(); }
});
