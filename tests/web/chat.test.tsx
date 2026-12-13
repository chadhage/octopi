import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ChatPanel } from "../../src/client/Chat.tsx";
import type { ConversationDetail, RunEvent } from "../../src/shared/contracts.ts";
import { ApiFixture, activeRun, agent, conversationId, deferred, detail, failure } from "./fixtures.ts";

class EventStream {
  static instances: EventStream[] = [];
  readonly close = vi.fn();
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  constructor(readonlyUrl: string) { this.url = readonlyUrl; EventStream.instances.push(this); }
  readonly url: string;
  open() { this.onopen?.(new Event("open")); }
  error() { this.onerror?.(new Event("error")); }
  send(event: RunEvent) { this.raw(JSON.stringify(event)); }
  raw(data: string) { this.onmessage?.(new MessageEvent<string>("message", { data })); }
}
beforeEach(() => { EventStream.instances = []; vi.stubGlobal("EventSource", EventStream); });
function props() {
  return {
    conversationId, agents: [agent], hasProviders: true, hasVerifiedProvider: true,
    onSetup: vi.fn(), onCreate: vi.fn(), onUpdated: vi.fn(async () => {}),
  };
}
async function stream() {
  await waitFor(() => expect(EventStream.instances).toHaveLength(1));
  const source = EventStream.instances[0]; if (!source) throw new Error("Missing stream");
  return source;
}
function click(name: string | RegExp) { fireEvent.click(screen.getByRole("button", { name })); }

it("the welcome screen offers guided setup or a chosen agent without creating work automatically", () => {
  const callbacks = props();
  const { rerender } = render(<ChatPanel {...callbacks} conversationId={null} agents={[]} hasProviders={false} hasVerifiedProvider={false} />);
  click("Guided setup"); expect(callbacks.onSetup).toHaveBeenCalledOnce();
  rerender(<ChatPanel {...callbacks} conversationId={null} agents={[agent, { ...agent, id: "another", name: "Another agent", description: "" }]} />);
  click(/^Another agent/); expect(callbacks.onCreate).toHaveBeenCalledWith("another");
});

it("a shared conversation discovers another member's run, permits queuing, and clears on access loss", async () => {
  const sharedDetail = (running = false) => {
    const result = detail(running);
    result.conversation.collaboration = { scope: "shared", workspaceId: null, owner: false, canModerate: false, queued: 0 };
    const message = result.messages[0];
    if (message) message.author = "teammate";
    return result;
  };
  const path = `/api/conversations/${conversationId}`;
  const router = new ApiFixture().on("GET", path, sharedDetail())
    .on("POST", `${path}/runs`, { ...activeRun, id: "queued", status: "queued" });
  render(<ChatPanel {...props()} />);
  const live = await stream();
  expect(live.url).toBe(`${path}/live`);
  router.on("GET", path, sharedDetail(true));
  act(() => live.raw(JSON.stringify({ type: "changed", revision: 1 })));
  expect(await screen.findByText("teammate")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Cancel run" })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("textbox", { name: "Message your agent" }), { target: { value: "Queue my turn" } });
  click("Send message");
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Message your agent" })).toHaveValue(""));
  act(() => live.raw(JSON.stringify({ type: "revoked" })));
  expect(await screen.findByText("You no longer have access to this conversation.")).toBeInTheDocument();
  expect(screen.queryByText("Fixture question")).not.toBeInTheDocument();
});

it("conversation loading and send failures remain actionable; keyboard shortcuts do not create duplicate runs", async () => {
  const loading = deferred<ConversationDetail>(), posting = deferred<unknown>();
  const router = new ApiFixture().handle("GET", `/api/conversations/${conversationId}`, () => loading.promise)
    .on("GET", `/api/conversations/${conversationId}/runs`, { runs: [] })
    .on("POST", `/api/conversations/${conversationId}/runs`, failure(503, "Model busy"));
  const callbacks = props();
  render(<ChatPanel {...callbacks} />);
  expect(screen.getByText("Loading conversation...")).toBeInTheDocument();
  const empty = detail(); empty.agent = { ...empty.agent, description: "" };
  await act(async () => { loading.resolve(empty); });
  expect(await screen.findByText("Your conversation starts here.")).toBeInTheDocument();
  click("Run history"); expect(await screen.findByRole("dialog")).toHaveAccessibleName("Run history"); click("Close dialog");
  const input = screen.getByRole("textbox", { name: "Message your agent" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(router.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  fireEvent.change(input, { target: { value: "Hello fixture" } });
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.keyDown(input, { key: "a" });
  expect(router.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  click("Send message");
  expect(await screen.findByRole("alert")).toHaveTextContent("Model busy");
  expect(input).toHaveValue("Hello fixture");
  router.handle("POST", `/api/conversations/${conversationId}/runs`, () => posting.promise)
    .on("GET", `/api/conversations/${conversationId}`, detail(true));
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(router.fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
  await act(async () => { posting.resolve(activeRun); });
  const source = await stream();
  expect(input).toHaveValue("");
  const saved = detail(); saved.messages = [{ id: "assistant-1", role: "assistant", content: "Persisted answer", status: "complete", error: null }];
  router.on("GET", `/api/conversations/${conversationId}`, saved);
  act(() => { source.open(); source.send({ type: "delta", text: "Streamed answer" }); });
  expect(screen.getByText("Streamed answer")).toBeInTheDocument();
  act(() => source.send({ type: "completed" }));
  expect(await screen.findByText("Persisted answer")).toBeInTheDocument();
  expect(callbacks.onUpdated).toHaveBeenCalledTimes(2);
  expect(source.close).toHaveBeenCalled();
});

it("tool events, per-call approvals, cancellation errors, and scroll following update the active run", async () => {
  let current = detail(true);
  const router = new ApiFixture().handle("GET", `/api/conversations/${conversationId}`, () => current)
    .on("POST", "/api/runs/run-1/approvals/approval-1", undefined)
    .on("POST", "/api/runs/run-1/approvals/approval-2", failure(409, "Approval already changed"))
    .on("POST", "/api/runs/run-1/cancel", failure(503, "Cancel unavailable"));
  const callbacks = props(), { container } = render(<ChatPanel {...callbacks} />);
  const source = await stream();
  act(() => source.open());
  expect(screen.getByRole("status")).toHaveTextContent("Live");
  const scroll = container.querySelector(".message-scroller");
  if (!(scroll instanceof HTMLElement)) throw new Error("Missing conversation scroller");
  Object.defineProperties(scroll, { scrollHeight: { configurable: true, value: 1_000 }, clientHeight: { configurable: true, value: 200 } });
  scroll.scrollTop = 0; fireEvent.scroll(scroll);
  act(() => source.send({ type: "delta", text: "First" }));
  expect(scroll.scrollTop).toBe(0);
  scroll.scrollTop = 790; fireEvent.scroll(scroll);
  act(() => source.send({ type: "delta", text: " reply" }));
  expect(scroll.scrollTop).toBe(1_000);
  const first = { id: "tool-1", name: "lookup", arguments: { query: "fixture" } };
  act(() => {
    source.send({ type: "tool-start", call: first, displayName: "Fixture lookup" });
    source.send({ type: "tool-start", call: first, displayName: "Fixture lookup" });
    source.send({ type: "tool-start", call: { ...first, id: "tool-2" }, displayName: "Other lookup" });
  });
  expect(screen.getByText("Tool activity (2)")).toBeInTheDocument();
  act(() => {
    source.send({ type: "tool-end", callId: "tool-1", result: { content: "Found fixture", isError: false } });
    source.send({ type: "tool-end", callId: "tool-2", result: { content: "Lookup failed", isError: true } });
    source.send({ type: "approval-required", approvalId: "approval-1", call: first, displayName: "Read a fixture", expiresAt: 1_700_000_000_000 });
    source.send({ type: "approval-required", approvalId: "approval-1", call: first, displayName: "Read a fixture", expiresAt: 1_700_000_000_000 });
  });
  expect(screen.getByText("Found fixture")).toBeInTheDocument();
  expect(screen.getByText("Lookup failed")).toBeInTheDocument();
  expect(screen.getAllByRole("region", { name: "Tool approval" })).toHaveLength(1);
  click("Deny");
  await waitFor(() => expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled());
  act(() => {
    source.send({ type: "approval-resolved", approvalId: "approval-1", approved: false });
    source.send({ type: "approval-required", approvalId: "approval-2", call: first, displayName: "Another approval", expiresAt: 1_700_000_000_000 });
  });
  click("Allow this call");
  expect(await screen.findByRole("alert")).toHaveTextContent("Approval already changed");
  router.on("POST", "/api/runs/run-1/approvals/approval-2", undefined);
  click("Allow this call");
  await waitFor(() => expect(screen.getByRole("button", { name: "Allow this call" })).toBeEnabled());
  act(() => source.send({ type: "approval-resolved", approvalId: "approval-2", approved: true }));
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Message your agent" }), { key: "Enter" });
  click("Cancel run");
  expect(await screen.findByRole("alert")).toHaveTextContent("Cancel unavailable");
  router.on("POST", "/api/runs/run-1/cancel", undefined); click("Cancel run");
  current = detail(); current.messages = [{ id: "assistant-1", role: "assistant", content: "", status: "cancelled", error: "Run was cancelled" }];
  act(() => source.send({ type: "error", message: "Cancelled by user", cancelled: true, code: "RUN_CANCELLED" }));
  expect(await screen.findByText("No text response.")).toBeInTheDocument();
  expect(screen.getByText("Run was cancelled")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("Cancelled by user");
});

it("SSE reconnects check persisted run status and ignore queued callbacks after navigation", async () => {
  const router = new ApiFixture().on("GET", `/api/conversations/${conversationId}`, detail(true))
    .on("GET", "/api/runs/run-1", activeRun);
  const callbacks = props();
  const { unmount } = render(<ChatPanel {...callbacks} />);
  const source = await stream();
  act(() => source.error());
  expect(await screen.findByRole("status")).toHaveTextContent("Reconnecting. Your run continues");
  await waitFor(() => expect(router.fetch).toHaveBeenCalledTimes(2));
  router.on("GET", "/api/runs/run-1", failure(503, "Run status unavailable"));
  act(() => source.error());
  expect(await screen.findByRole("alert")).toHaveTextContent("Run status unavailable");
  router.on("GET", "/api/runs/run-1", { ...activeRun, status: "completed" }).on("GET", `/api/conversations/${conversationId}`, detail());
  act(() => source.error());
  expect(await screen.findByText(`Meet ${agent.name}`)).toBeInTheDocument();
  expect(source.close).toHaveBeenCalled();
  unmount();
  const requests = router.fetch.mock.calls.length;
  act(() => { source.open(); source.error(); source.send({ type: "delta", text: "Late response" }); });
  expect(router.fetch).toHaveBeenCalledTimes(requests);
});

it.each(["{invalid", '{"type":"delta","text":7}'])("rejects malformed streaming data instead of treating it as success: %s", async (data) => {
  new ApiFixture().on("GET", `/api/conversations/${conversationId}`, detail(true));
  render(<ChatPanel {...props()} />);
  const source = await stream();
  act(() => source.raw(data));
  expect(screen.getByRole("alert")).toHaveTextContent("Invalid event stream:");
  expect(source.close).toHaveBeenCalled();
});

it("unavailable conversations and settings-refresh failures are reported explicitly", async () => {
  const router = new ApiFixture().on("GET", `/api/conversations/${conversationId}`, failure(404, "Conversation missing"));
  const callbacks = props();
  const { rerender } = render(<ChatPanel {...callbacks} />);
  expect(await screen.findByText("Conversation unavailable")).toBeInTheDocument();
  expect(screen.getByText("Conversation missing")).toBeInTheDocument();
  router.on("GET", `/api/conversations/${conversationId}`, detail()).on("POST", `/api/conversations/${conversationId}/runs`, activeRun);
  callbacks.onUpdated.mockRejectedValueOnce(new Error("Settings refresh failed"));
  rerender(<ChatPanel key="retry" {...callbacks} />);
  const input = await screen.findByRole("textbox", { name: "Message your agent" });
  fireEvent.change(input, { target: { value: "Retained on the server" } }); click("Send message");
  expect(await screen.findByRole("alert")).toHaveTextContent("Settings refresh failed");
});
