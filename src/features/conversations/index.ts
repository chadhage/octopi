import type { FeatureContext } from "../../platform/contracts.js";
import { action, errorPanel, field, formSubmit, node } from "../ui.js";

interface Conversation {
  id: string;
  title: string;
  agent: { id: string; name: string };
}
interface Run {
  id: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  error: string | null;
}
interface Approval {
  id: string;
  call: { id: string; name: string; arguments: unknown };
  expiresAt: string;
}
interface Detail {
  conversation: Conversation;
  messages: { role: string; content: string; isError?: boolean }[];
  activeRun: Run | null;
  approvals: Approval[];
}

export function mount(element: HTMLElement, context: FeatureContext) {
  const abort = new AbortController();
  let selectionAbort = new AbortController();
  let selected: string | undefined;
  let generation = 0;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let run: Run | null = null;
  let pendingTurn = false;
  const retryKeys = new Map<string, string>();
  let listVersion = 0;
  let detailVersion = 0;
  let pollFailures = 0;
  let pollError = "";
  const error = errorPanel();
  const list = node("ul", undefined, "items");
  const detail = node("section", undefined, "card stack");
  const title = node("h2", "Select a conversation");
  const runStatus = node("p", undefined, "hint");
  runStatus.setAttribute("role", "status");
  const transcript = node("div", undefined, "transcript");
  transcript.setAttribute("aria-label", "Transcript");
  const approvals = node("div", undefined, "stack");
  const composer = node("form", undefined, "stack");
  const input = field("Message", "", true);
  input.input.required = true;
  input.input.maxLength = 32_000;
  const send = node("button", "Send message", "primary");
  send.type = "submit";
  send.disabled = true;
  const cancel = action("Cancel run", async () => {
    if (!selected || !run) return;
    const version = generation;
    await request(`/runs/${encodeURIComponent(run.id)}/cancel`, { method: "POST" }, true);
    if (version === generation) await refreshDetail(version);
  }, error);
  cancel.hidden = true;
  composer.append(input.label, send, cancel);
  detail.append(title, runStatus, transcript, approvals, composer);
  const request = <T>(path: string, init?: RequestInit, selection = false) =>
    context.request<T>(path, { ...init, signal: selection ? selectionAbort.signal : abort.signal });
  const isActive = (value: Run | null) => value?.status === "queued" || value?.status === "running";

  function updateControls() {
    send.disabled = !selected || pendingTurn || isActive(run);
    input.input.disabled = !selected;
    cancel.hidden = !isActive(run);
  }
  function report(cause: unknown, version = generation) {
    if (!disposed && version === generation && !(cause instanceof DOMException && cause.name === "AbortError")) {
      error.textContent = cause instanceof Error ? cause.message : String(cause);
    }
  }
  function schedule(version: number) {
    clearTimeout(timer);
    if (version !== generation || disposed || !selected) return;
    timer = setTimeout(() => {
      void refreshDetail(version).catch(cause => {
        if (disposed || version !== generation) return;
        report(cause, version);
        pollError = error.textContent ?? "";
        ++pollFailures;
        schedule(version);
      });
    }, Math.min(1500 * 2 ** pollFailures, 15_000));
  }
  async function refreshDetail(version: number) {
    if (!selected || disposed || version !== generation) return;
    const snapshotVersion = ++detailVersion;
    const data = await request<Detail>(`/conversations/${encodeURIComponent(selected)}`, undefined, true);
    if (disposed || version !== generation || snapshotVersion !== detailVersion) return;
    let latestRun = data.activeRun;
    if (!latestRun && run) {
      const result = await request<{ run: Run }>(`/runs/${encodeURIComponent(run.id)}`, undefined, true);
      if (disposed || version !== generation || snapshotVersion !== detailVersion) return;
      latestRun = result.run;
    }
    pollFailures = 0;
    if (pollError && error.textContent === pollError) error.textContent = "";
    pollError = "";
    title.textContent = data.conversation.title || data.conversation.agent.name;
    transcript.replaceChildren();
    if (!data.messages.length) transcript.append(node("p", "No messages yet.", "hint"));
    for (const message of data.messages) {
      const row = node("article", undefined, "message");
      row.append(node("strong", message.role), node("span", message.content));
      if (message.isError) row.append(node("strong", "Tool error"));
      transcript.append(row);
    }
    run = latestRun;
    runStatus.textContent = run ? `Run ${run.status}${run.error ? `: ${run.error}` : ""}` : "Ready";
    approvals.replaceChildren();
    for (const approval of data.approvals ?? []) {
      const card = node("section", undefined, "approval stack");
      const controls = node("div", undefined, "actions");
      const decide = async (approved: boolean) => {
        controls.querySelectorAll("button").forEach(button => { button.disabled = true; });
        try {
          if (!run) throw new Error("This run is no longer active.");
          await request(`/runs/${encodeURIComponent(run.id)}/approvals/${encodeURIComponent(approval.id)}`, {
            method: "POST", body: JSON.stringify({ approved }),
          }, true);
          if (version === generation) await refreshDetail(version);
        } finally {
          controls.querySelectorAll("button").forEach(button => { button.disabled = false; });
        }
      };
      card.append(node("h3", `Approval needed: ${approval.call.name}`),
        node("pre", JSON.stringify(approval.call.arguments, null, 2)),
        node("p", `Expires: ${approval.expiresAt}`, "hint"));
      controls.append(action("Approve", () => decide(true), error, true), action("Deny", () => decide(false), error));
      card.append(controls);
      approvals.append(card);
    }
    updateControls();
    // Poll canonical snapshots rather than replaying partial text into the transcript.
    // The feature contract intentionally exposes authenticated JSON requests only.
    if (isActive(run) || pendingTurn) schedule(version);
    else clearTimeout(timer);
  }
  async function select(id: string) {
    ++generation;
    selectionAbort.abort();
    selectionAbort = new AbortController();
    clearTimeout(timer);
    selected = id;
    run = null;
    pendingTurn = false;
    pollFailures = 0;
    pollError = "";
    input.input.value = "";
    error.textContent = "";
    transcript.replaceChildren();
    approvals.replaceChildren();
    title.textContent = "Loading conversation…";
    runStatus.textContent = "";
    send.disabled = true;
    cancel.hidden = true;
    const version = generation;
    try { await refreshDetail(version); }
    catch (cause) { report(cause, version); }
  }
  async function refreshList() {
    const version = ++listVersion;
    const result = await request<{ conversations: Conversation[] }>("/conversations");
    if (disposed || version !== listVersion) return;
    list.replaceChildren();
    if (!result.conversations.length) list.append(node("li", "No conversations yet."));
    for (const conversation of result.conversations) {
      const item = node("li");
      item.append(action(conversation.title || conversation.agent.name, () => select(conversation.id), error));
      list.append(item);
    }
  }
  formSubmit(composer, error, async () => {
    if (!selected || pendingTurn || isActive(run)) return;
    const text = input.input.value.trim();
    if (!text) throw new Error("Enter a message.");
    const version = generation;
    const id = selected;
    const retryKey = JSON.stringify([id, text]);
    const requestId = retryKeys.get(retryKey) ?? crypto.randomUUID();
    retryKeys.set(retryKey, requestId);
    pendingTurn = true;
    updateControls();
    try {
      const result = await request<{ run: Run }>(`/conversations/${encodeURIComponent(id)}/turns`, {
        method: "POST",
        body: JSON.stringify({ input: text, requestId }),
      }, true);
      if (retryKeys.get(retryKey) === requestId) retryKeys.delete(retryKey);
      if (disposed || version !== generation) return;
      input.input.value = "";
      run = result.run;
      runStatus.textContent = `Run ${run.status}`;
      await refreshDetail(version);
    } catch (cause) {
      report(cause, version);
    } finally {
      if (version === generation) {
        pendingTurn = false;
        updateControls();
        if (isActive(run)) schedule(version);
      }
    }
  }, updateControls);
  const create = node("form", undefined, "stack");
  const agentId = field("Agent ID");
  agentId.input.required = true;
  const createButton = node("button", "New conversation", "primary");
  createButton.type = "submit";
  create.append(node("h2", "Start a conversation"), agentId.label,
    node("p", "Copy an ID from Agents. Conversations keep a snapshot of that agent.", "hint"), createButton);
  formSubmit(create, error, async () => {
    const version = generation;
    const result = await request<{ conversation: Conversation }>("/conversations", {
      method: "POST", body: JSON.stringify({ agentId: agentId.input.value.trim() }),
    });
    if (disposed) return;
    if (version === generation) await select(result.conversation.id);
    await refreshList();
  });
  const sidebar = node("section", undefined, "card stack");
  sidebar.append(create, node("h2", "Conversations"), action("Refresh list", refreshList, error), list,
    action("Refresh conversation", async () => {
      error.textContent = "";
      await refreshDetail(generation);
    }, error));
  const columns = node("div", undefined, "columns");
  columns.append(sidebar, detail);
  element.replaceChildren(node("h1", "Conversations"), error, columns);
  input.input.disabled = true;
  void refreshList().catch(cause => report(cause));
  return () => {
    disposed = true;
    ++generation;
    clearTimeout(timer);
    abort.abort();
    selectionAbort.abort();
    element.replaceChildren();
  };
}
