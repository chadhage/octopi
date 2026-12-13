import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/server/config.ts";
import { createIsolatedTools } from "../src/server/tool-runner.ts";
import type { PodmanCommand } from "../src/server/tool-runner.ts";

const image = `sha256:${"a".repeat(64)}`;
const tool = { name: "lookup", description: "Fixture lookup", inputSchema: { type: "object" }, image };

test("given no configured tool images, server custom tools are disabled without contacting Podman", async () => {
  const unused: PodmanCommand = async () => assert.fail("Podman should not be contacted");
  assert.deepEqual(await createIsolatedTools([], undefined, unused), []);
});

test("given an unpinned image or host launch options, tool configuration is rejected", () => {
  const env = { OCTOPI_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64") };
  for (const invalid of [{ ...tool, image: "fixture:latest" }, { ...tool, mounts: ["/host"] }]) {
    assert.throws(() => loadConfig({ ...env, OCTOPI_ISOLATED_TOOLS: JSON.stringify([invalid]) }));
  }
  assert.throws(() => loadConfig({ ...env, OCTOPI_ISOLATED_TOOLS: JSON.stringify([tool, tool]) }), /unique/);
  assert.deepEqual(loadConfig({ ...env, OCTOPI_ISOLATED_TOOLS: JSON.stringify([tool]) }).isolatedTools, [tool]);
});

test("given an approved invocation, only its arguments enter a constrained one-use container", async () => {
  const calls: { args: readonly string[]; input: string | undefined }[] = [];
  const command: PodmanCommand = async (args, options) => {
    calls.push({ args, input: options?.input });
    return args[0] === "info" ? "true v2\n" : args[0] === "start" ? "answer" : "";
  };
  const [lookup] = await createIsolatedTools([tool], undefined, command);
  assert.ok(lookup?.requiresApproval);
  const argumentsOnly = { query: "read data; not a shell command" };
  assert.equal(await lookup.execute(argumentsOnly, new AbortController().signal), "answer");
  const [info, create, start, remove] = calls;
  assert.equal(info?.args[0], "info");
  assert.ok(create && start && remove);
  assert.equal(create.args[0], "create");
  assert.equal(create.args.at(-1), image);
  for (const option of ["--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--user=65534:65534", "--image-volume=ignore", "--timeout=30"]) {
    assert.ok(create.args.includes(option), option);
  }
  const name = create.args.find((argument) => argument.startsWith("--name="))?.slice(7);
  assert.ok(name);
  assert.deepEqual(start, { args: ["start", "--attach", "--interactive", name], input: JSON.stringify(argumentsOnly) });
  assert.deepEqual(remove.args, ["rm", "--force", "--time=0", "--ignore", name]);
  await assert.rejects(lookup.execute({ oversize: "x".repeat(65_536) }, new AbortController().signal), /64 KiB/);
  assert.equal(calls.length, 4);
});

test("given cancellation, the runner removes the container before returning and does not expose runtime errors", async () => {
  const controller = new AbortController();
  let removed = false;
  const command: PodmanCommand = async ([verb], options) => {
    if (verb === "info") return "true v2";
    if (verb === "rm") removed = true;
    if (verb === "start") {
      assert.ok(options?.signal);
      controller.abort(new Error("cancelled by owner"));
      assert.equal(options.signal.aborted, true);
      throw new Error("private fixture stderr");
    }
    return "";
  };
  const [lookup] = await createIsolatedTools([tool], undefined, command);
  assert.ok(lookup);
  await assert.rejects(lookup.execute({}, controller.signal), /cancelled by owner/);
  assert.equal(removed, true);
});

test("given cancellation during container creation, the worker is never started", async () => {
  const controller = new AbortController();
  const verbs: (string | undefined)[] = [];
  const [lookup] = await createIsolatedTools([tool], undefined, async ([verb]) => {
    verbs.push(verb);
    if (verb === "info") return "true v2";
    if (verb === "create") controller.abort(new Error("cancelled during creation"));
    return "";
  });
  assert.ok(lookup);
  await assert.rejects(lookup.execute({}, controller.signal), /cancelled during creation/);
  assert.deepEqual(verbs, ["info", "create", "rm"]);
});

test("given an unavailable or rootful runtime, configuration fails closed", async () => {
  await assert.rejects(createIsolatedTools([tool], undefined, async () => "false v2"), /rootless/);
  await assert.rejects(createIsolatedTools([tool], undefined, async () => "true v1"), /cgroups v2/);
  await assert.rejects(createIsolatedTools([tool], undefined, async () => { throw new Error("private path"); }),
    (error: Error) => /Podman/.test(error.message) && !error.message.includes("private path"));
});

test("given a failed runtime or cleanup, return a safe error and report only the container identifier", async () => {
  let failCleanup = false;
  const reported: string[] = [];
  const [lookup] = await createIsolatedTools([tool], (container) => reported.push(container), async ([verb]) => {
    if (verb === "info") return "true v2";
    if (verb === "start" || (verb === "rm" && failCleanup)) throw new Error("private fixture stderr");
    return "";
  });
  assert.ok(lookup);
  const signal = new AbortController().signal;
  await assert.rejects(lookup.execute({}, signal), { message: "Isolated tool failed, exceeded its limits, or could not be started." });
  assert.deepEqual(reported, []);
  failCleanup = true;
  await assert.rejects(lookup.execute({}, signal), { message: "Isolated tool cleanup failed." });
  assert.match(reported[0] ?? "", /^octopi-tool-[a-f0-9-]+$/);
  await assert.rejects(lookup.execute({}, signal), /runner is disabled/);
});
