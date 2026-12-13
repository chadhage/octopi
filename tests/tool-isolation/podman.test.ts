import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { createIsolatedTools } from "../../src/server/tool-runner.ts";
import { eventually } from "../fixtures.ts";

test("rootless Podman enforces isolation, bounded I/O, cancellation and the runtime deadline", { timeout: 90_000 }, async () => {
  const image = process.env.OCTOPI_TEST_TOOL_IMAGE;
  assert.ok(image, "Set OCTOPI_TEST_TOOL_IMAGE to the fixture's locally built image ID.");
  const list = (runningOnly = false) => execFileSync("/usr/bin/podman", [
    "--remote=false", "ps", ...(runningOnly ? [] : ["--all"]),
    "--filter", `ancestor=${image}`, "--filter", "name=octopi-tool-", "--format", "{{.Names}}",
  ], { encoding: "utf8", timeout: 5_000 }).trim();
  const [tool] = await createIsolatedTools([{ name: "fixture", description: "Containment fixture", inputSchema: {}, image }]);
  assert.ok(tool);
  const signal = new AbortController().signal;
  const payload = { query: "quotes \" and shell-like text; returned unchanged" };
  assert.equal(await tool.execute(payload, signal), JSON.stringify(payload));
  assert.equal(list(), "");
  await assert.rejects(tool.execute({ mode: "large" }, signal), /Isolated tool failed/);
  assert.equal(list(), "");

  const controller = new AbortController();
  const cancelled = assert.rejects(tool.execute({ mode: "wait" }, controller.signal), /fixture cancellation/);
  try {
    const container = await eventually(() => list(true) || undefined, 10_000);
    assert.equal(execFileSync("/usr/bin/podman", [
      "--remote=false", "inspect", "--format", "{{.Config.Timeout}} {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}}", container,
    ], { encoding: "utf8", timeout: 5_000 }).trim(), "30 134217728 32");
  } finally {
    controller.abort(new Error("fixture cancellation"));
    await cancelled;
  }
  assert.equal(list(), "");

  const started = performance.now();
  await assert.rejects(tool.execute({ mode: "wait" }, signal), /Isolated tool failed/);
  assert.ok(performance.now() - started >= 25_000, "The fixture must actually reach the runtime deadline.");
  assert.equal(list(), "");
});
