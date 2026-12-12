import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import {
  ArrowUp, Bot, Check, ChevronDown, CircleAlert, LoaderCircle, MessageSquare,
  History, Plus, ShieldCheck, Square, Wrench,
} from "lucide-react";
import {
  conversationDetailSchema, runEventSchema, runViewSchema,
} from "../shared/contracts.ts";
import type { AgentView, ConversationDetail, RunEvent } from "../shared/contracts.ts";
import { api, errorMessage, noContent, write } from "./api.ts";
import { EmptyState } from "./components.tsx";
import { RunInspector } from "./RunInspector.tsx";

type Approval = Extract<RunEvent, { type: "approval-required" }>;
interface Activity { id: string; name: string; status: "running" | "complete" | "failed"; output?: string }

export function ChatPanel({ conversationId, agents, hasProviders, hasVerifiedProvider, onSetup, onCreate, onUpdated }: {
  conversationId: string | null;
  agents: AgentView[];
  hasProviders: boolean;
  hasVerifiedProvider: boolean;
  onSetup: () => void;
  onCreate: (agentId: string) => void;
  onUpdated: () => Promise<void>;
}) {
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [connection, setConnection] = useState("Connecting");
  const [inspector, setInspector] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const selected = useRef(conversationId);
  selected.current = conversationId;
  const reload = useCallback(async () => {
    if (!conversationId) return;
    const result = await api(`/api/conversations/${conversationId}`, conversationDetailSchema);
    if (selected.current === conversationId) setDetail(result);
  }, [conversationId]);

  useEffect(() => {
    let active = true;
    setDetail(null); setInput(""); setError(""); setApprovals([]); setActivity([]); setInspector(false);
    follow.current = true;
    if (conversationId) {
      setLoading(true);
      reload().catch((failure: unknown) => { if (active) setError(errorMessage(failure)); })
        .finally(() => { if (active) setLoading(false); });
    } else setLoading(false);
    return () => { active = false; };
  }, [conversationId, reload]);

  const runId = detail?.activeRun?.id;
  const assistantMessageId = detail?.activeRun?.assistantMessageId;
  useEffect(() => {
    if (!runId || !assistantMessageId) return;
    let text = "";
    let active = true;
    const source = new EventSource(`/api/runs/${runId}/events`);
    setApprovals([]); setActivity([]); setConnection("Connecting");
    source.onopen = () => { if (active) setConnection("Live"); };
    source.onmessage = (message) => {
      if (!active) return;
      let event: RunEvent;
      try { event = runEventSchema.parse(JSON.parse(message.data)); }
      catch (failure) { source.close(); setError(`Invalid event stream: ${errorMessage(failure)}`); return; }
      if (event.type === "delta") {
        text += event.text;
        const content = text;
        setDetail((current) => current ? {
          ...current, messages: current.messages.map((item) => item.id === assistantMessageId ? { ...item, content } : item),
        } : current);
      }
      if (event.type === "tool-start") {
        const item = event;
        setActivity((current) => [...current.filter((entry) => entry.id !== item.call.id), {
          id: item.call.id, name: item.displayName, status: "running",
        }]);
      }
      if (event.type === "tool-end") {
        const item = event;
        setActivity((current) => current.map((entry) => entry.id === item.callId ? {
          ...entry, status: item.result.isError ? "failed" : "complete", output: item.result.content,
        } : entry));
      }
      if (event.type === "approval-required") {
        const item = event;
        setApprovals((current) => [...current.filter((entry) => entry.approvalId !== item.approvalId), item]);
      }
      if (event.type === "approval-resolved") {
        const id = event.approvalId;
        setApprovals((current) => current.filter((entry) => entry.approvalId !== id));
      }
      if (event.type === "completed" || event.type === "error") {
        source.close(); setApprovals([]);
        if (event.type === "error") setError(event.message);
        Promise.all([reload(), onUpdated()]).catch((failure: unknown) => {
          if (active) setError(errorMessage(failure));
        });
      }
    };
    source.onerror = () => {
      if (!active) return;
      setConnection("Reconnecting");
      api(`/api/runs/${runId}`, runViewSchema).then((run) => {
        if (["completed", "failed", "cancelled"].includes(run.status)) {
          source.close();
          return Promise.all([reload(), onUpdated()]);
        }
        return undefined;
      }).catch((failure: unknown) => {
        if (active) setError(errorMessage(failure));
      });
    };
    return () => { active = false; source.close(); };
  }, [runId, assistantMessageId, reload, onUpdated]);

  useEffect(() => {
    if (follow.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [detail?.messages, approvals, activity, error]);

  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (!conversationId || !input.trim() || sending || runId) return;
    setSending(true); setError(""); follow.current = true;
    try {
      await write(`/api/conversations/${conversationId}/runs`, "POST", runViewSchema, { input });
      setInput("");
      await Promise.all([reload(), onUpdated()]);
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setSending(false); }
  }
  function onKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !runId) {
      event.preventDefault(); void send();
    }
  }
  async function decide(approvalId: string, approved: boolean) {
    setSending(true);
    try { await write(`/api/runs/${runId}/approvals/${approvalId}`, "POST", noContent, { approved }); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setSending(false); }
  }

  if (!conversationId) return <div className="welcome-page">
    <span className="eyebrow"><span className="status-dot" />YOUR AGENTS. YOUR MODELS. ANY DEVICE.</span>
    <div className="welcome-mark"><Bot size={34} /></div>
    <h1>A little more intelligence.<br /><span>A lot more possibility.</span></h1>
    <p className="welcome-description">One workspace for your agents, tools, and conversations.<br className="desktop-break" /> Connect a model and make it your own.</p>
    {agents.length ? <div className="launch-grid">{agents.map((agent) => <button key={agent.id} className="launch-card" onClick={() => onCreate(agent.id)}>
      <span className="agent-avatar"><Bot size={20} /></span><strong>{agent.name}</strong><p>{agent.description || "Start a new conversation"}</p><span className="text-link">Start conversation <Plus size={14} /></span>
    </button>)}</div> : <div className="onboarding-card">
      <span className="step-number">01</span><div><h3>From a connection to a working agent</h3>
        <p>Check readiness, verify a real model response, then choose a purpose. Templates never enable tools automatically.</p>
        <ol className="setup-checklist"><li data-complete={hasProviders}>Save a connection</li><li data-complete={hasVerifiedProvider}>Verify the model</li><li data-complete="false">Define your agent</li></ol></div>
      <button className="button primary" onClick={onSetup}><Plus size={16} />Guided setup</button>
    </div>}
    <div className="welcome-features"><span><ShieldCheck size={16} />Keys stay on your server</span><span><MessageSquare size={16} />Conversations follow you</span><span><Wrench size={16} />Tools with your approval</span></div>
  </div>;
  if (loading) return <div className="center-loading"><LoaderCircle className="spin" />Loading conversation...</div>;
  if (!detail) return <EmptyState title="Conversation unavailable" description={error || "Select another conversation or start a new one."} />;
  return <section className="chat-panel">
    <div className="chat-heading"><span className="agent-avatar"><Bot size={20} /></span><div><h1>{detail.conversation.title}</h1>
      <p>{detail.agent.name}<span className="separator" />{detail.agent.model}</p></div>
      <button className="button secondary small-button history-button" onClick={() => setInspector(true)}><History size={14} />Run history</button></div>
    <div className="message-scroller" ref={scroller} onScroll={() => {
      const element = scroller.current;
      if (element) follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 120;
    }}>
      {!detail.messages.length && <EmptyState title={`Meet ${detail.agent.name}`} description={detail.agent.description || "Your conversation starts here."} />}
      <div className="messages" role="log" aria-label="Conversation messages">
        {detail.messages.map((message) => <article key={message.id} className={`message ${message.role}`}>
          <div className={`message-avatar ${message.role}`}>{message.role === "assistant" ? <Bot size={18} /> : "You"}</div>
          <div className="message-body"><div className="message-label">{message.role === "assistant" ? detail.agent.name : "You"}
            {message.status === "pending" && <span className="tag subtle">Working</span>}</div>
            <div className="message-text">{message.content || (message.status === "pending" ? <span className="thinking"><i /><i /><i /></span> : "No text response.")}</div>
            {message.error && <p className="message-error"><CircleAlert size={15} />{message.error}</p>}
          </div>
        </article>)}
        {!!activity.length && <details className="activity-panel"><summary><Wrench size={14} />Tool activity ({activity.length})<ChevronDown size={14} /></summary>
          {activity.map((item) => <div key={item.id} className="activity-item"><span>{item.status === "running" ? <LoaderCircle size={14} className="spin" /> : item.status === "complete" ? <Check size={14} /> : <CircleAlert size={14} />}{item.name}</span>
            {item.output && <pre>{item.output}</pre>}</div>)}</details>}
        {approvals.map((approval) => <section key={approval.approvalId} className="approval-card" aria-label="Tool approval">
          <span className="eyebrow"><ShieldCheck size={14} />YOUR APPROVAL IS REQUIRED</span><h3>{approval.displayName}</h3>
          <p>Review the arguments before allowing this tool to run. Approval is valid for this call only.</p>
          <pre>{JSON.stringify(approval.call.arguments, null, 2)}</pre>
          <div className="approval-actions"><small>Expires at {new Date(approval.expiresAt).toLocaleTimeString()}</small>
            <button className="button secondary" disabled={sending} onClick={() => { void decide(approval.approvalId, false); }}>Deny</button>
            <button className="button primary" disabled={sending} onClick={() => { void decide(approval.approvalId, true); }}>Allow this call</button></div>
        </section>)}
      </div>
    </div>
    <div className="composer-area">
      {error && <div role="alert" className="inline-error"><CircleAlert size={16} />{error}</div>}
      {runId && <p className="run-status" role="status"><LoaderCircle size={13} className="spin" />
        {connection === "Reconnecting" ? "Reconnecting. Your run continues on the server." : approvals.length ? "Waiting for your approval" : "Agent is working"}
        <span className="status-dot" />{connection}</p>}
      <form className="composer" onSubmit={(event) => { void send(event); }}>
        <textarea rows={2} maxLength={32_000} aria-label="Message your agent" placeholder={`Message ${detail.agent.name}...`}
          value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={onKey} />
        <div className="composer-footer"><span><ShieldCheck size={13} />Server-backed conversation</span>
          {runId ? <button className="send-button stop" type="button" aria-label="Cancel run" onClick={() => {
            write(`/api/runs/${runId}/cancel`, "POST", noContent).catch((failure: unknown) => setError(errorMessage(failure)));
          }}><Square size={16} /></button> : <button className="send-button" type="submit" aria-label="Send message" disabled={!input.trim() || sending}>
            {sending ? <LoaderCircle size={19} className="spin" /> : <ArrowUp size={21} />}</button>}
        </div>
      </form>
      <p className="composer-hint">AI can make mistakes. Review important answers and tool requests.</p>
    </div>
    {inspector && <RunInspector conversationId={conversationId} onClose={() => setInspector(false)} />}
  </section>;
}
