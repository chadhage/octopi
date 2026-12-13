import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { z } from "zod";
import { createApp } from "../src/server/app.ts";
import { runToolLoop } from "../src/core/providers/loop.ts";
import { defaultCollaborationConfig } from "../src/server/config.ts";
import { conversationDetailSchema, runViewSchema, workspaceDetailSchema } from "../src/shared/contracts.ts";
import { account, agent, config, createAgent, echo, eventually, isolatedToolFixture, request } from "./fixtures.ts";

const idSchema = z.object({ id: z.string() });
const liveSchema = z.object({ type: z.enum(["changed", "revoked"]), revision: z.number().optional() });

async function liveEvents(url: string, cookie: string) {
  const response = await fetch(url, { headers: { cookie }, signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200);
  const stream = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  assert.ok(stream);
  let buffer = "";
  return {
    async next() {
      while (true) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (line.startsWith("data: ")) return liveSchema.parse(JSON.parse(line.slice(6)));
        } else {
          const chunk = await stream.read();
          if (chunk.done) throw new Error("Conversation stream closed before the next event.");
          buffer += chunk.value;
        }
      }
    },
    close: () => stream.cancel(),
  };
}

test("two accounts submit concurrent turns to a live shared conversation; FIFO, authorship, and revocation hold", async (t) => {
  const turns = new EventEmitter();
  const started: string[][] = [];
  const { app, store } = await createApp({
    config: config(), logger: false, backendFactory: () => ({ run: async (input) => {
      started.push(input.messages.map((message) => message.content));
      const result = await echo(input);
      await once(turns, "release", { signal: input.signal });
      return result;
    } }),
  });
  t.after(() => app.close());
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const owner = await account(store);
  const member = await account(store, "bob");
  const outsider = await account(store, "carol");
  const { id: agentId } = await createAgent(app, owner.cookie);
  const response = await request(app, owner.cookie, "POST", "/api/conversations", { agentId, destination: { scope: "shared" } });
  assert.equal(response.statusCode, 201);
  const base = `/api/conversations/${idSchema.parse(response.json()).id}`;
  assert.equal((await request(app, outsider.cookie, "GET", base)).statusCode, 404);
  assert.equal((await request(app, owner.cookie, "PUT", `${base}/members`, { username: "bob" })).statusCode, 204);
  const live = await liveEvents(`${address}${base}/live`, member.cookie);
  try {
    const initial = await live.next();
    assert.equal(initial.type, "changed");
    const responses = await Promise.all([
      request(app, owner.cookie, "POST", `${base}/runs`, { input: "From Alice" }),
      request(app, member.cookie, "POST", `${base}/runs`, { input: "From Bob" }),
    ]);
    assert.deepEqual(responses.map((item) => item.statusCode), [202, 202]);
    const [aliceRun, bobRun] = responses.map((item) => runViewSchema.parse(item.json()));
    assert.ok(aliceRun && bobRun);
    assert.deepEqual([aliceRun.status, bobRun.status].sort(), ["queued", "running"]);
    const change = await live.next();
    assert.ok(change.revision !== undefined && change.revision !== initial.revision);
    const detail = conversationDetailSchema.parse((await request(app, member.cookie, "GET", base)).json());
    const expected = aliceRun.status === "running" ? ["From Alice", "From Bob"] : ["From Bob", "From Alice"];
    assert.deepEqual(detail.messages.filter((item) => item.role === "user").map((item) => [item.content, item.author]),
      expected.map((input) => [input, input === "From Alice" ? "alice" : "bob"]));
    assert.equal(detail.conversation.collaboration?.queued, 1);
    assert.equal(started.length, 1);
    assert.equal((await request(app, owner.cookie, "PUT", `${base}/sharing`, { shared: false })).statusCode, 409);
    assert.equal((await request(app, member.cookie, "POST", `/api/runs/${detail.activeRun?.id}/cancel`)).statusCode, 403);
    assert.equal((await request(app, outsider.cookie, "GET", `/api/runs/${bobRun.id}`)).statusCode, 404);
    turns.emit("release");
    await eventually(() => started.length === 2 ? true : undefined);
    assert.deepEqual(started, [[expected[0]], [expected[0], `Reply to: ${expected[0]}`, expected[1]]]);
    const revokedTurn = runViewSchema.parse((await request(app, member.cookie, "POST", `${base}/runs`, { input: "Do not execute" })).json());
    assert.equal(revokedTurn.status, "queued");
    assert.equal((await request(app, owner.cookie, "DELETE", `${base}/members/${member.user.id}`)).statusCode, 204);
    let event = await live.next();
    while (event.type === "changed") event = await live.next();
    assert.equal(event.type, "revoked");
    turns.emit("release");
    await eventually(() => store.getRun(owner.user.id, revokedTurn.id).status === "cancelled" ? true : undefined);
    assert.equal(started.length, 2);
    assert.equal((await request(app, member.cookie, "GET", base)).statusCode, 404);
    assert.equal((await request(app, owner.cookie, "PUT", `${base}/members`, { username: "bob" })).statusCode, 204);
    assert.equal((await request(app, owner.cookie, "PUT", `${base}/sharing`, { shared: false })).statusCode, 204);
    assert.equal((await request(app, owner.cookie, "PUT", `${base}/sharing`, { shared: true })).statusCode, 204);
    assert.equal((await request(app, member.cookie, "GET", base)).statusCode, 404);
  } finally { await live.close(); }
});

test("team membership, owner connections, moderation policy, editing delegation and defaults are enforced", async (t) => {
  const turns = new EventEmitter();
  const { app, store } = await createApp({
    config: { ...config(), collaboration: { ...defaultCollaborationConfig, memberModeration: false } },
    logger: false, backendFactory: () => ({ run: async (input) => {
      await once(turns, "release", { signal: input.signal });
      return echo(input);
    } }),
  });

  t.after(() => app.close());
  const owner = await account(store);
  const editor = await account(store, "editor");
  const other = await account(store, "elsewhere");
  const { id: sourceId, providerId } = await createAgent(app, owner.cookie);
  const created = await request(app, owner.cookie, "POST", "/api/workspaces", { name: "Design" });
  assert.equal(created.statusCode, 201);
  const workspaceId = idSchema.parse(created.json()).id;
  const base = `/api/workspaces/${workspaceId}`;
  assert.equal((await request(app, owner.cookie, "PUT", base, { name: "Design", rules: { memberModeration: true } })).statusCode, 403);
  assert.equal((await request(app, owner.cookie, "PUT", `${base}/members`, { username: "editor", role: "editor" })).statusCode, 204);
  const published = await request(app, owner.cookie, "POST", `${base}/agents`, { agentId: sourceId });
  assert.equal(published.statusCode, 201);
  const agentId = idSchema.parse(published.json()).id;
  const updatedAgent = { name: "Team agent", description: "", instructions: "Use the team brief.", providerId: "not-editable" };
  const catalog = z.object({ agents: z.array(z.unknown()) });
  const beforeDelegation = await request(app, editor.cookie, "GET", base);
  assert.deepEqual(catalog.parse(beforeDelegation.json()).agents, [
    { id: agentId, name: agent.name, description: agent.description ?? "", model: agent.model },
  ]);
  assert.equal((await request(app, editor.cookie, "PUT", `${base}/agents/${agentId}`, updatedAgent)).statusCode, 403);
  assert.equal((await request(app, owner.cookie, "PUT", base, { name: "Design", rules: { memberAgentEditing: true } })).statusCode, 200);
  assert.equal((await request(app, editor.cookie, "PUT", `${base}/agents/${agentId}`, updatedAgent)).statusCode, 204);
  assert.equal((await request(app, other.cookie, "GET", base)).statusCode, 404);
  const workspace = workspaceDetailSchema.parse((await request(app, editor.cookie, "GET", base)).json());
  assert.equal(workspace.agents[0]?.name, updatedAgent.name);
  assert.ok(workspace.agents[0] && "instructions" in workspace.agents[0]);
  assert.equal(workspace.agents[0].instructions, updatedAgent.instructions);
  assert.equal(store.getAgent(owner.user.id, sourceId).name, agent.name);
  assert.equal((await request(app, editor.cookie, "GET", `/api/providers/${providerId}/models`)).statusCode, 404);
  const destination = { scope: "workspace", workspaceId };
  assert.equal((await request(app, editor.cookie, "PUT", "/api/preferences", { conversationDestination: destination })).statusCode, 200);
  assert.equal((await request(app, editor.cookie, "POST", "/api/conversations", { agentId, destination, memberModeration: true })).statusCode, 403);
  const createdChat = await request(app, editor.cookie, "POST", "/api/conversations", { agentId });
  assert.equal(createdChat.statusCode, 201);
  const chat = `/api/conversations/${idSchema.parse(createdChat.json()).id}`;
  const memberResponse = await request(app, editor.cookie, "GET", chat);
  const detail = conversationDetailSchema.parse(memberResponse.json());
  assert.deepEqual(z.object({ agent: z.unknown() }).parse(memberResponse.json()).agent,
    { name: updatedAgent.name, description: "", model: agent.model });
  assert.equal(detail.conversation.collaboration?.owner, false);
  assert.equal(detail.conversation.collaboration?.canModerate, false);
  const ownerResponse = await request(app, owner.cookie, "GET", chat);
  assert.equal(ownerResponse.statusCode, 200);
  assert.equal(z.object({ agent: z.object({ providerId: z.string() }) }).parse(ownerResponse.json()).agent.providerId, providerId);
  assert.equal((await request(app, editor.cookie, "DELETE", chat)).statusCode, 404);
  const active = runViewSchema.parse((await request(app, editor.cookie, "POST", `${chat}/runs`, { input: "Active" })).json());
  const queued = runViewSchema.parse((await request(app, editor.cookie, "POST", `${chat}/runs`, { input: "Queued" })).json());
  assert.equal(active.status, "running");
  assert.equal(queued.status, "queued");
  assert.equal((await request(app, editor.cookie, "DELETE", `${base}/agents/${agentId}`)).statusCode, 403);
  assert.equal((await request(app, owner.cookie, "DELETE", `${base}/agents/${agentId}`)).statusCode, 204);
  assert.equal((await request(app, editor.cookie, "POST", "/api/conversations", { agentId })).statusCode, 404);
  assert.equal((await request(app, editor.cookie, "POST", `${chat}/runs`, { input: "Blocked" })).statusCode, 409);
  assert.equal((await request(app, owner.cookie, "POST", `${chat}/runs`, { input: "Also blocked" })).statusCode, 409);
  assert.equal(store.getRun(owner.user.id, queued.id).status, "cancelled");
  assert.throws(() => store.promoteRun(owner.user.id, queued.id), /read-only/);
  await eventually(() => store.getRun(owner.user.id, active.id).status === "cancelled" ? true : undefined);
  const readOnly = conversationDetailSchema.parse((await request(app, editor.cookie, "GET", chat)).json());
  assert.equal(readOnly.conversation.collaboration?.readOnly, true);
  assert.ok(readOnly.messages.some((message) => message.content === "Active"));
  assert.equal((await request(app, owner.cookie, "DELETE", `${base}/members/${editor.user.id}`)).statusCode, 204);
  assert.equal((await request(app, editor.cookie, "GET", chat)).statusCode, 404);
});

test("private chats with previously shared context retain mandatory tool approval", async (t) => {
  let calls = 0;
  const tool = "lookup";
  const { app, store } = await createApp({
    ...isolatedToolFixture(tool, async () => { calls++; return "value"; }), logger: false, backendFactory: () => ({ run: (input) => {
      if (input.messages.at(-1)?.content !== "Read a value") return echo(input);
      let step = 0;
      return runToolLoop(input, async (_messages, emit) => {
        if (++step === 1) return [{ id: "call", name: tool, arguments: {} }];
        emit("Done");
        return [];
      });

      test("given a submitter loses membership while approval is pending, no isolated tool is dispatched", async (t) => {
        let calls = 0;
        const { app, store } = await createApp({
          ...isolatedToolFixture("lookup", async () => { calls++; return "value"; }), logger: false,
          backendFactory: () => ({ run: (input) => {
            let step = 0;
            return runToolLoop(input, async (_messages, emit) => {
              if (++step === 1) return [{ id: "call", name: "lookup", arguments: {} }];
              emit("Done");
              return [];
            });
          } }),
        });
        t.after(() => app.close());
        const owner = await account(store);
        const member = await account(store, "bob");
        const { id: agentId } = await createAgent(app, owner.cookie, ["lookup"]);
        const id = store.createConversation(owner.user.id, agentId, { scope: "shared" });
        const base = `/api/conversations/${id}`;
        assert.equal((await request(app, owner.cookie, "PUT", `${base}/members`, { username: "bob" })).statusCode, 204);
        const run = runViewSchema.parse((await request(app, member.cookie, "POST", `${base}/runs`, { input: "Read a value" })).json());
        const approval = await eventually(() => store.events(run.id).map(({ event }) => event).find((event) => event.type === "approval-required"));
        assert.equal((await request(app, owner.cookie, "DELETE", `${base}/members/${member.user.id}`)).statusCode, 204);
        assert.equal((await request(app, owner.cookie, "POST", `/api/runs/${run.id}/approvals/${approval.approvalId}`, { approved: true })).statusCode, 204);
        await eventually(() => store.getRun(owner.user.id, run.id).status === "completed" ? true : undefined);
        assert.equal(calls, 0);
        const outcome = store.events(run.id).map(({ event }) => event).find((event) => event.type === "tool-end");
        assert.ok(outcome?.result.isError);
        assert.match(outcome.result.content, /no longer authorized/);
      });
    } }),
  });
  t.after(() => app.close());
  const owner = await account(store);
  const member = await account(store, "bob");
  const { id: agentId } = await createAgent(app, owner.cookie, [tool]);
  const id = store.createConversation(owner.user.id, agentId, { scope: "shared" });
  const base = `/api/conversations/${id}`;
  assert.equal((await request(app, owner.cookie, "PUT", `${base}/members`, { username: "bob" })).statusCode, 204);
  const sharedTurn = runViewSchema.parse((await request(app, member.cookie, "POST", `${base}/runs`, { input: "Consider this context" })).json());
  await eventually(() => store.getRun(owner.user.id, sharedTurn.id).status === "completed" ? true : undefined);
  assert.equal((await request(app, owner.cookie, "PUT", `${base}/sharing`, { shared: false })).statusCode, 204);
  assert.equal(store.collaboration.requireConversation(owner.user.id, id).collaborativeHistory, 1);
  const turn = runViewSchema.parse((await request(app, owner.cookie, "POST", `${base}/runs`, { input: "Read a value" })).json());
  const approval = await eventually(() => store.events(turn.id).map(({ event }) => event).find((event) => event.type === "approval-required"));
  assert.equal(calls, 0);
  assert.equal((await request(app, owner.cookie, "POST", `/api/runs/${turn.id}/approvals/${approval.approvalId}`, { approved: false })).statusCode, 204);
  await eventually(() => store.getRun(owner.user.id, turn.id).status === "completed" ? true : undefined);
  assert.equal(calls, 0);
});

test("the shared queue caps waiting turns at 20 and restarts only never-started work in order", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "octopi-queue-"));
  const settings = config(join(folder, "queue.sqlite"));
  const first = await createApp({ config: settings, logger: false, backendFactory: () => ({ run: echo }) });
  let reopened: Awaited<ReturnType<typeof createApp>> | undefined;
  t.after(async () => {
    await first.app.close(); await reopened?.app.close();
    await rm(folder, { recursive: true, force: true });
  });
  const owner = await account(first.store);
  const { id: agentId } = await createAgent(first.app, owner.cookie);
  const id = first.store.createConversation(owner.user.id, agentId, { scope: "shared" });
  const interrupted = first.store.enqueueRun(owner.user.id, id, "Already started");
  first.store.promoteRun(owner.user.id, interrupted.id);
  const queue = Array.from({ length: 20 }, (_, index) => first.store.enqueueRun(owner.user.id, id, `Waiting ${index}`));
  const excess = await request(first.app, owner.cookie, "POST", `/api/conversations/${id}/runs`, { input: "Over limit" });
  assert.equal(excess.statusCode, 429);
  await first.app.close();

  const executed: string[] = [];
  reopened = await createApp({ config: settings, logger: false, backendFactory: () => ({ run: (input) => {
    executed.push(input.messages.at(-1)?.content ?? "");
    return echo(input);
  } }) });
  const { store } = reopened;
  await eventually(() => queue.every((run) => store.getRun(owner.user.id, run.id).status === "completed") ? true : undefined);
  assert.deepEqual(executed, queue.map((run) => run.input));
  assert.equal(store.getRun(owner.user.id, interrupted.id).status, "failed");
});
