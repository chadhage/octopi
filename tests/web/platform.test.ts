import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, getByLabelText, getByRole, waitFor } from "@testing-library/dom";
import type { FeatureContext, FeatureModule } from "../../src/platform/contracts.js";
import { apiOrigin, featureContext } from "../../src/shell/http.js";
import { createFeatureHost, modulePath } from "../../src/shell/lifecycle.js";
import { mount as mountAgents } from "../../src/features/agents/index.js";
import { mount as mountConversations } from "../../src/features/conversations/index.js";

afterEach(() => { document.body.replaceChildren(); });

function container() {
  const element = document.createElement("div");
  document.body.append(element);
  return element;
}
function context(implementation: (path: string, init?: RequestInit) => Promise<unknown>): FeatureContext {
  return { api: "/api/test", request: implementation as FeatureContext["request"] };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("platform authenticated requests", () => {
  it("uses explicit API origin, scoped bearer tokens, and never includes browser credentials", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true })));
    vi.stubGlobal("fetch", fetch);
    const api = featureContext(apiOrigin("https://api.example.test"), "/api/workspace", async () => "access-token");
    await expect(api.request("/agents", { method: "POST", body: "{}" })).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.example.test/api/workspace/agents");
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("error");
    expect(init.headers.get("Authorization")).toBe("Bearer access-token");
    expect(init.headers.get("Content-Type")).toBe("application/json");
  });
  it("does not retry mutations and exposes HTTP errors as text", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "Agent unavailable" }), { status: 503 }))
      .mockResolvedValueOnce(new Response("Upstream connection failed", { status: 502, statusText: "Bad Gateway" }));
    vi.stubGlobal("fetch", fetch);
    const api = featureContext("https://api.example.test", "/api/workspace", async () => "token");
    await expect(api.request("/agents", { method: "POST", body: "{}" })).rejects.toThrow("503");
    expect(fetch).toHaveBeenCalledOnce();
    await expect(api.request("/agents")).rejects.toThrow("502 Bad Gateway");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("accepts empty deletion responses but surfaces malformed successful API responses", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("not JSON", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const api = featureContext("https://api.example.test", "/api/workspace", async () => "token");
    await expect(api.request("/agents/owned-agent", { method: "DELETE" })).resolves.toBeUndefined();
    await expect(api.request("/agents")).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("rejects unconfigured origins and paths that escape feature boundaries", async () => {
    expect(() => apiOrigin(undefined)).toThrow("VITE_API_ORIGIN");
    expect(() => apiOrigin("https://api.example.test/path")).toThrow("origin");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const prefix of ["/other", "//remote.test", "/api//execution"]) {
      expect(() => featureContext("https://api.example.test", prefix, async () => "token")).toThrow("prefix");
    }
    const api = featureContext("https://api.example.test", "/api/execution", async () => "token");
    for (const path of ["../workspace", "/../workspace", "//remote.test", "/%2e%2e/workspace", "/x%2f..%2fworkspace"]) {
      await expect(api.request(path)).rejects.toThrow("path");
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("platform module lifecycle", () => {
  it("rejects remote, nested, query-string and traversal imports", () => {
    for (const path of ["https://evil.test/features/a.js", "//evil.test/a.js", "/features/../a.js", "/features/a.js?x", "/features/sub/a.js"]) {
      expect(() => modulePath(path)).toThrow();
    }
    expect(modulePath("/features/agents.js")).toBe("/features/agents.js");
  });
  it("ignores late module loads and disposes mounted features on navigation", async () => {
    const host = container();
    const slow = deferred<FeatureModule>();
    const mountSlow = vi.fn();
    const cleanup = vi.fn();
    const mountFast = vi.fn(() => cleanup);
    const load = vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValue({ mount: mountFast });
    const router = createFeatureHost(host, load);
    const api = context(async () => ({}));
    const first = router.show("/features/agents.js", api);
    await router.show("/features/conversations.js", api);
    slow.resolve({ mount: mountSlow });
    await first;
    expect(mountSlow).not.toHaveBeenCalled();
    expect(mountFast).toHaveBeenCalledOnce();
    router.dispose();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(host).toBeEmptyDOMElement();
  });
  it("renders module errors safely without HTML interpretation", async () => {
    const host = container();
    const router = createFeatureHost(host, async () => { throw new Error("<img src=x onerror=alert(1)>"); });
    await router.show("/features/agents.js", context(async () => ({})));
    expect(getByRole(host, "alert")).toHaveTextContent("<img");
    expect(host.querySelector("img")).toBeNull();
  });
  it("cleans up the previous feature and recovers after a new feature throws while mounting", async () => {
    const host = container();
    const cleanup = vi.fn();
    const load = vi.fn()
      .mockResolvedValueOnce({ mount: (element: HTMLElement) => { element.textContent = "First feature"; return cleanup; } })
      .mockResolvedValueOnce({ mount: () => { throw new Error("Mount failed"); } })
      .mockResolvedValueOnce({ mount: (element: HTMLElement) => { element.textContent = "Recovered feature"; } });
    const router = createFeatureHost(host, load);
    const api = context(async () => ({}));
    await router.show("/features/agents.js", api);
    await router.show("/features/conversations.js", api);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(getByRole(host, "alert")).toHaveTextContent("Mount failed");
    expect(host).not.toHaveTextContent("First feature");
    await router.show("/features/agents.js", api);
    expect(host).toHaveTextContent("Recovered feature");
    expect(host.querySelector("[role=alert]")).toBeNull();
    router.dispose();
  });
});

describe("platform agents microapp", () => {
  const savedAgent = {
    id: "agent-1", name: "Research agent", description: "Research helper", instructions: "Research carefully",
    provider: "anthropic", model: "test-model", maxSteps: 4, enabledTools: ["search", "read_file"],
  };
  it("preserves a rejected create draft and allows an explicit successful retry", async () => {
    const host = container();
    let stored = false;
    let attempts = 0;
    const request = vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        if (++attempts === 1) throw new Error("Request failed (503): Creation unavailable");
        stored = true;
        return { agent: savedAgent };
      }
      return { agents: stored ? [savedAgent] : [] };
    });
    const cleanup = mountAgents(host, context(request));
    await waitFor(() => expect(host).toHaveTextContent("No agents yet"));
    for (const [label, value] of [
      ["Name", savedAgent.name], ["Description", savedAgent.description],
      ["Instructions", savedAgent.instructions], ["Model", savedAgent.model],
      ["Maximum steps (1–32)", "4"], ["Enabled tools (optional, comma-separated)", "search, read_file"],
    ]) fireEvent.input(getByLabelText(host, label!), { target: { value } });
    fireEvent.change(getByLabelText(host, "Provider"), { target: { value: "anthropic" } });
    const submit = () => fireEvent.submit(getByRole(host, "button", { name: "Save agent" }).closest("form")!);
    fireEvent.input(getByLabelText(host, "Enabled tools (optional, comma-separated)"), { target: { value: "invalid/tool" } });
    submit();
    await waitFor(() => expect(getByRole(host, "alert")).toHaveTextContent("tool names"));
    expect(attempts).toBe(0);
    fireEvent.input(getByLabelText(host, "Enabled tools (optional, comma-separated)"), { target: { value: "search, read_file" } });
    submit();
    await waitFor(() => expect(getByRole(host, "alert")).toHaveTextContent("Creation unavailable"));
    expect(getByLabelText(host, "Name")).toHaveValue(savedAgent.name);
    expect(getByRole(host, "button", { name: "Save agent" })).toBeEnabled();
    expect(attempts).toBe(1);
    submit();
    await waitFor(() => expect(getByRole(host, "heading", { name: "Edit agent" })).toBeVisible());
    expect(attempts).toBe(2);
    expect(getByRole(host, "alert")).toBeEmptyDOMElement();
    const mutation = request.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(mutation[1]!.body as string)).toEqual({
      name: savedAgent.name, description: savedAgent.description, instructions: savedAgent.instructions,
      provider: "anthropic", model: savedAgent.model, maxSteps: 4, enabledTools: ["search", "read_file"],
    });
    const copy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
    fireEvent.click(getByRole(host, "button", { name: "Copy ID" }));
    await waitFor(() => expect(copy).toHaveBeenCalledWith(savedAgent.id));
    cleanup();
  });
  it("keeps an agent after cancelled or failed deletion and removes it only after successful retry", async () => {
    const host = container();
    let deleted = false;
    let attempts = 0;
    const request = vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        if (++attempts === 1) throw new Error("Request failed (409): Agent is busy");
        deleted = true;
        return undefined;
      }
      return { agents: deleted ? [] : [savedAgent] };
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const cleanup = mountAgents(host, context(request));
    await waitFor(() => expect(host).toHaveTextContent(savedAgent.name));
    fireEvent.click(getByRole(host, "button", { name: savedAgent.name }));
    await waitFor(() => expect(getByRole(host, "button", { name: "Delete agent" })).toBeVisible());
    fireEvent.click(getByRole(host, "button", { name: "Delete agent" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(attempts).toBe(0);
    await waitFor(() => expect(getByRole(host, "button", { name: "Delete agent" })).toBeEnabled());
    confirm.mockReturnValue(true);
    fireEvent.click(getByRole(host, "button", { name: "Delete agent" }));
    await waitFor(() => expect(getByRole(host, "alert")).toHaveTextContent("Agent is busy"));
    expect(getByLabelText(host, "Name")).toHaveValue(savedAgent.name);
    expect(getByRole(host, "button", { name: savedAgent.name })).toBeVisible();
    expect(getByRole(host, "button", { name: "Delete agent" })).toBeEnabled();
    expect(attempts).toBe(1);
    fireEvent.click(getByRole(host, "button", { name: "Delete agent" }));
    await waitFor(() => expect(host).toHaveTextContent("No agents yet"));
    expect(getByRole(host, "heading", { name: "Create agent" })).toBeVisible();
    expect(attempts).toBe(2);
    expect(getByRole(host, "alert")).toBeEmptyDOMElement();
    cleanup();
  });
  it("renders API values as text, saves the actual agent shape, and aborts on disposal", async () => {
    const host = container();
    const agent = {
      id: "agent-1", name: "<img src=x onerror=alert(1)>", description: "", instructions: "Help",
      provider: "openai", model: "test-model", maxSteps: 8, enabledTools: [],
    };
    const request = vi.fn(async (_path: string, init?: RequestInit) => init?.method ? { agent } : { agents: [agent] });
    const cleanup = mountAgents(host, context(request));
    await waitFor(() => expect(host).toHaveTextContent(agent.name));
    expect(host.querySelector("img")).toBeNull();
    fireEvent.click(getByRole(host, "button", { name: agent.name }));
    await waitFor(() => expect(getByLabelText(host, "Name")).toHaveValue(agent.name));
    fireEvent.input(getByLabelText(host, "Name"), { target: { value: "Updated" } });
    fireEvent.submit(getByRole(host, "button", { name: "Save agent" }).closest("form")!);
    await waitFor(() => expect(request).toHaveBeenCalledWith("/agents/agent-1", expect.objectContaining({ method: "PUT" })));
    const mutation = request.mock.calls.find(([, init]) => init?.method === "PUT")!;
    expect(JSON.parse(mutation[1]!.body as string)).toMatchObject({ name: "Updated", provider: "openai", maxSteps: 8 });
    const signal = request.mock.calls[0]![1]!.signal!;
    cleanup();
    expect(signal.aborted).toBe(true);
    expect(host).toBeEmptyDOMElement();
  });
  it("shows failed API loads and never updates after unmount", async () => {
    const host = container();
    const result = deferred<unknown>();
    const cleanup = mountAgents(host, context(() => result.promise));
    cleanup();
    result.resolve({ agents: [{ name: "Late" }] });
    await Promise.resolve();
    expect(host).toBeEmptyDOMElement();
    const cleanup2 = mountAgents(host, context(async () => { throw new Error("Request failed (401)"); }));
    await waitFor(() => expect(getByRole(host, "alert")).toHaveTextContent("401"));
    cleanup2();
  });
});

describe("platform conversations microapp", () => {
  const conversation = (id: string) => ({ id, title: `Chat ${id}`, agent: { id: "agent-1", name: "Agent" } });
  it("shows a rejected conversation creation and opens the new conversation after explicit retry", async () => {
    const host = container();
    let attempts = 0;
    let created = false;
    const chat = { ...conversation("created"), title: "" };
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        if (++attempts === 1) throw new Error("Agent is unavailable");
        created = true;
        return { conversation: chat };
      }
      if (path === "/conversations") return { conversations: created ? [chat] : [] };
      return { conversation: chat, messages: [], activeRun: null, approvals: [] };
    });
    const cleanup = mountConversations(host, context(request));
    await waitFor(() => expect(host).toHaveTextContent("No conversations yet"));
    fireEvent.input(getByLabelText(host, "Agent ID"), { target: { value: " agent-1 " } });
    const create = () => fireEvent.submit(getByRole(host, "button", { name: "New conversation" }).closest("form")!);
    create();
    await waitFor(() => expect(getByRole(host, "alert")).toHaveTextContent("Agent is unavailable"));
    expect(getByLabelText(host, "Agent ID")).toHaveValue(" agent-1 ");
    expect(getByRole(host, "button", { name: "New conversation" })).toBeEnabled();
    expect(attempts).toBe(1);
    create();
    await waitFor(() => expect(getByRole(host, "heading", { name: "Agent" })).toBeVisible());
    expect(request).toHaveBeenCalledWith("/conversations", expect.objectContaining({ method: "POST", body: '{"agentId":"agent-1"}' }));
    expect(getByRole(host, "button", { name: "Agent" })).toBeVisible();
    expect(getByRole(host, "button", { name: "Send message" })).toBeEnabled();
    expect(getByRole(host, "alert")).toBeEmptyDOMElement();
    expect(attempts).toBe(2);
    cleanup();
  });
  it("preserves rejected turn drafts and ignores a pending turn response after switching conversations", async () => {
    const host = container();
    let attempts = 0;
    const pending = deferred<unknown>();
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/conversations") return { conversations: [conversation("one"), conversation("two")] };
      if (init?.method === "POST") {
        if (++attempts === 1) throw new Error("Turn was rejected");
        return pending.promise;
      }
      return { conversation: conversation(path.endsWith("two") ? "two" : "one"), messages: [], activeRun: null, approvals: [] };
    });
    const cleanup = mountConversations(host, context(request));
    await waitFor(() => expect(host).toHaveTextContent("Chat one"));
    fireEvent.click(getByRole(host, "button", { name: "Chat one" }));
    await waitFor(() => expect(getByRole(host, "button", { name: "Send message" })).toBeEnabled());
    const submit = () => fireEvent.submit(getByRole(host, "button", { name: "Send message" }).closest("form")!);
    fireEvent.input(getByLabelText(host, "Message"), { target: { value: "   " } });
    submit();
    await waitFor(() => expect(getByRole(host, "alert")).toHaveTextContent("Enter a message"));
    expect(attempts).toBe(0);
    fireEvent.input(getByLabelText(host, "Message"), { target: { value: "Original draft" } });
    submit();
    await waitFor(() => expect(getByRole(host, "alert")).toHaveTextContent("Turn was rejected"));
    expect(getByLabelText(host, "Message")).toHaveValue("Original draft");
    expect(getByRole(host, "button", { name: "Send message" })).toBeEnabled();
    expect(attempts).toBe(1);
    submit();
    await waitFor(() => expect(attempts).toBe(2));
    const turnSignal = request.mock.calls.filter(([, init]) => init?.method === "POST").at(-1)![1]!.signal!;
    fireEvent.click(getByRole(host, "button", { name: "Chat two" }));
    await waitFor(() => expect(getByRole(host, "heading", { name: "Chat two" })).toBeVisible());
    expect(turnSignal.aborted).toBe(true);
    fireEvent.input(getByLabelText(host, "Message"), { target: { value: "New conversation draft" } });
    pending.resolve({ run: { id: "stale-run", status: "running", error: null } });
    await waitFor(() => expect(getByRole(host, "button", { name: "Send message" })).toBeEnabled());
    expect(getByLabelText(host, "Message")).toHaveValue("New conversation draft");
    expect(host).not.toHaveTextContent("Run running");
    expect(attempts).toBe(2);
    cleanup();
  });
  it("ignores stale conversation responses and clears the previous message draft", async () => {
    const host = container();
    const first = deferred<unknown>();
    const request = vi.fn(async (path: string) => {
      if (path === "/conversations") return { conversations: [conversation("one"), conversation("two")] };
      if (path === "/conversations/one") return first.promise;
      return { conversation: conversation("two"), messages: [{ role: "user", content: "<script>bad</script>" }], activeRun: null, approvals: [] };
    });
    const cleanup = mountConversations(host, context(request));
    await waitFor(() => expect(host).toHaveTextContent("Chat one"));
    fireEvent.click(getByRole(host, "button", { name: "Chat one" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith("/conversations/one", expect.anything()));
    fireEvent.input(getByLabelText(host, "Message"), { target: { value: "Do not send to next chat" } });
    fireEvent.click(getByRole(host, "button", { name: "Chat two" }));
    await waitFor(() => expect(getByRole(host, "heading", { name: "Chat two" })).toBeVisible());
    first.resolve({ conversation: conversation("one"), messages: [{ role: "user", content: "OLD" }], activeRun: null, approvals: [] });
    await Promise.resolve();
    expect(host).not.toHaveTextContent("OLD");
    expect(getByLabelText(host, "Message")).toHaveValue("");
    expect(host.querySelector("script")).toBeNull();
    cleanup();
  });
  it("sends a UUID turn once, disables sending during a run, and exposes approval/cancel controls", async () => {
    const host = container();
    let active = false;
    const run = { id: "run-1", status: "running", error: null };
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/conversations") return { conversations: [conversation("one")] };
      if (path.endsWith("/turns")) { active = true; return { run }; }
      if (init?.method === "POST") return {};
      return {
        conversation: conversation("one"), messages: [],
        activeRun: active ? run : null,
        approvals: active ? [{ id: "approval-1", call: { id: "tool-1", name: "write_file", arguments: { path: "a" } }, expiresAt: "later" }] : [],
      };
    });
    const cleanup = mountConversations(host, context(request));
    await waitFor(() => expect(host).toHaveTextContent("Chat one"));
    fireEvent.click(getByRole(host, "button", { name: "Chat one" }));
    await waitFor(() => expect(getByRole(host, "button", { name: "Send message" })).toBeEnabled());
    fireEvent.input(getByLabelText(host, "Message"), { target: { value: "Hello" } });
    fireEvent.submit(getByRole(host, "button", { name: "Send message" }).closest("form")!);
    await waitFor(() => expect(getByRole(host, "button", { name: "Approve" })).toBeVisible());
    expect(getByRole(host, "button", { name: "Send message" })).toBeDisabled();
    const turn = request.mock.calls.filter(([path]) => path.endsWith("/turns"));
    expect(turn).toHaveLength(1);
    expect(JSON.parse(turn[0]![1]!.body as string)).toMatchObject({ input: "Hello", requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    fireEvent.click(getByRole(host, "button", { name: "Deny" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith("/runs/run-1/approvals/approval-1", expect.objectContaining({ body: '{"approved":false}' })));
    fireEvent.click(getByRole(host, "button", { name: "Cancel run" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith("/runs/run-1/cancel", expect.objectContaining({ method: "POST" })));
    cleanup();
    expect(host).toBeEmptyDOMElement();
  });
  it("reuses an unacknowledged turn ID without deduplicating a later intentional send", async () => {
    const host = container();
    const ids: string[] = [];
    const run = { id: "run-1", status: "completed", error: null };
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/conversations") return { conversations: [conversation("one")] };
      if (path.endsWith("/turns")) {
        ids.push(JSON.parse(String(init?.body)).requestId);
        if (ids.length === 1) throw new Error("Response lost");
        return { run };
      }
      if (path.startsWith("/runs/")) return { run, approvals: [] };
      return { conversation: conversation("one"), messages: [], activeRun: null, approvals: [] };
    });
    const cleanup = mountConversations(host, context(request));
    await waitFor(() => expect(host).toHaveTextContent("Chat one"));
    fireEvent.click(getByRole(host, "button", { name: "Chat one" }));
    const send = getByRole(host, "button", { name: "Send message" });
    const message = getByLabelText(host, "Message");
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.input(message, { target: { value: "Hello" } });
    fireEvent.submit(send.closest("form")!);
    await waitFor(() => expect(host).toHaveTextContent("Response lost"));
    expect(message).toHaveValue("Hello");
    fireEvent.submit(send.closest("form")!);
    await waitFor(() => expect(host).toHaveTextContent("Run completed"));
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    fireEvent.input(message, { target: { value: "Hello" } });
    fireEvent.submit(send.closest("form")!);
    await waitFor(() => expect(ids).toHaveLength(3));
    expect(ids[2]).not.toBe(ids[1]);
    cleanup();
  });
  it("retrieves a terminal run after it leaves activeRun so failures are not lost", async () => {
    const host = container();
    let finished = false;
    const request = vi.fn(async (path: string) => {
      if (path === "/conversations") return { conversations: [conversation("one")] };
      if (path === "/runs/run-1") return { run: { id: "run-1", status: "failed", error: "Provider unavailable" }, approvals: [] };
      return {
        conversation: conversation("one"), messages: [],
        activeRun: finished ? null : { id: "run-1", status: "running", error: null }, approvals: [],
      };
    });
    const cleanup = mountConversations(host, context(request));
    await waitFor(() => expect(host).toHaveTextContent("Chat one"));
    fireEvent.click(getByRole(host, "button", { name: "Chat one" }));
    await waitFor(() => expect(host).toHaveTextContent("Run running"));
    finished = true;
    fireEvent.click(getByRole(host, "button", { name: "Refresh conversation" }));
    await waitFor(() => expect(host).toHaveTextContent("Run failed: Provider unavailable"));
    expect(getByRole(host, "button", { name: "Send message" })).toBeEnabled();
    cleanup();
  });
  it("keeps approvals and cancellation usable after rejected decisions without retrying mutations automatically", async () => {
    const host = container();
    let approvalPending = true;
    let cancelled = false;
    let approvalAttempts = 0;
    let cancelAttempts = 0;
    const run = () => ({ id: "run-1", status: cancelled ? "cancelled" : "running", error: null });
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/conversations") return { conversations: [conversation("one")] };
      if (path.endsWith("/approvals/approval-1") && init?.method === "POST") {
        if (++approvalAttempts === 1) throw new Error("Request failed (503): Decision unavailable");
        approvalPending = false;
        return { ok: true };
      }
      if (path.endsWith("/cancel") && init?.method === "POST") {
        if (++cancelAttempts === 1) throw new Error("Request failed (503): Cancellation unavailable");
        cancelled = true;
        return { run: run() };
      }
      if (path === "/runs/run-1") return { run: run(), approvals: [] };
      return {
        conversation: conversation("one"),
        messages: [{ role: "tool", content: "Retained transcript", isError: true }],
        activeRun: cancelled ? null : run(),
        approvals: approvalPending ? [{ id: "approval-1", call: { id: "tool-1", name: "write_file", arguments: {} }, expiresAt: "later" }] : [],
      };
    });
    const cleanup = mountConversations(host, context(request));
    await waitFor(() => expect(host).toHaveTextContent("Chat one"));
    fireEvent.click(getByRole(host, "button", { name: "Chat one" }));
    await waitFor(() => expect(getByRole(host, "button", { name: "Approve" })).toBeVisible());
    fireEvent.click(getByRole(host, "button", { name: "Approve" }));
    await waitFor(() => expect(getByRole(host, "alert")).toHaveTextContent("Decision unavailable"));
    expect(approvalAttempts).toBe(1);
    expect(getByRole(host, "button", { name: "Approve" })).toBeEnabled();
    expect(getByRole(host, "button", { name: "Deny" })).toBeEnabled();
    expect(host).toHaveTextContent("Retained transcript");
    fireEvent.click(getByRole(host, "button", { name: "Approve" }));
    await waitFor(() => expect(host).not.toHaveTextContent("Approval needed"));
    expect(approvalAttempts).toBe(2);
    expect(request).toHaveBeenCalledWith("/runs/run-1/approvals/approval-1", expect.objectContaining({ body: '{"approved":true}' }));
    fireEvent.click(getByRole(host, "button", { name: "Cancel run" }));
    await waitFor(() => expect(getByRole(host, "alert")).toHaveTextContent("Cancellation unavailable"));
    expect(cancelAttempts).toBe(1);
    expect(getByRole(host, "button", { name: "Cancel run" })).toBeEnabled();
    expect(getByRole(host, "button", { name: "Send message" })).toBeDisabled();
    fireEvent.click(getByRole(host, "button", { name: "Cancel run" }));
    await waitFor(() => expect(host).toHaveTextContent("Run cancelled"));
    expect(cancelAttempts).toBe(2);
    expect(getByRole(host, "button", { name: "Send message" })).toBeEnabled();
    expect(getByRole(host, "alert")).toBeEmptyDOMElement();
    cleanup();
  });
  it("backs off transient polling failures, recovers canonical messages, and aborts polling on unmount", async () => {
    vi.useFakeTimers();
    const host = container();
    let reads = 0;
    const lateRead = deferred<unknown>();
    const snapshot = {
      conversation: conversation("one"), messages: [{ role: "assistant", content: "Recovered answer" }],
      activeRun: { id: "run-1", status: "running", error: null }, approvals: [],
    };
    const request = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path === "/conversations") return { conversations: [conversation("one")] };
      ++reads;
      if (reads === 2) throw new Error("Temporary connection failure");
      if (reads === 4) return lateRead.promise;
      return reads === 1 ? { ...snapshot, messages: [] } : snapshot;
    });
    const cleanup = mountConversations(host, context(request));
    await vi.advanceTimersByTimeAsync(0);
    fireEvent.click(getByRole(host, "button", { name: "Chat one" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(1);
    await vi.advanceTimersByTimeAsync(1500);
    expect(getByRole(host, "alert")).toHaveTextContent("Temporary connection failure");
    expect(reads).toBe(2);
    await vi.advanceTimersByTimeAsync(2999);
    expect(reads).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toBe(3);
    expect(host).toHaveTextContent("Recovered answer");
    expect(getByRole(host, "alert")).toBeEmptyDOMElement();
    await vi.advanceTimersByTimeAsync(1500);
    expect(reads).toBe(4);
    const lastCall = request.mock.calls.at(-1)!;
    cleanup();
    expect(lastCall[1]!.signal!.aborted).toBe(true);
    lateRead.resolve(snapshot);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads).toBe(4);
    expect(host).toBeEmptyDOMElement();
    expect(vi.getTimerCount()).toBe(0);
  });
});
