import assert from "node:assert/strict";
import test from "node:test";
import { connectMcp } from "../src/core/mcp.ts";
import { Harness } from "../src/core/harness.ts";
import { runToolLoop } from "../src/core/providers/loop.ts";
import { restrictedFetch } from "../src/server/config.ts";
import { agent } from "./fixtures.ts";
import { startToolServer } from "./mcp-fixture.ts";

test("real Streamable HTTP MCP discovery and execution pass through harness approval", async (t) => {
  const server = await startToolServer();
  t.after(() => server.close());
  const connection = await connectMcp({
    id: "test-server", name: "Test notes", url: `${server.origin}/mcp`,
    fetch: restrictedFetch([server.origin]),
  });
  t.after(() => connection.close());
  const tool = connection.tools[0];
  assert.ok(tool);
  let approvals = 0;
  let turn = 0;
  const harness = new Harness({
    tools: connection.tools,
    backend: { run: (request) => runToolLoop(request, async (messages, emit) => {
      if (++turn === 1) return [{ id: "mcp-call", name: tool.name, arguments: { topic: "devices" } }];
      assert.match(messages.at(-1)?.content ?? "", /conversations follow the account/);
      emit("The note was read."); return [];
    }) },
  });
  const result = await harness.run({
    agent: { ...agent, enabledTools: [tool.name] }, input: "Read my note",
    approveTool: async () => { approvals++; assert.equal(server.executions(), 0); return true; },
  });
  assert.equal(result.text, "The note was read.");
  assert.equal(server.executions(), 1);
  assert.equal(approvals, 1);
  assert.deepEqual(server.errors, []);
});
