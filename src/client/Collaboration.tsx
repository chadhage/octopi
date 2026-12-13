import { useCallback, useEffect, useState } from "react";
import { z } from "zod";
import {
  collaborationOptionsSchema, memberViewSchema, sharedAgentEditSchema, workspaceDetailSchema,
  workspaceRoleSchema, workspaceViewSchema,
} from "../shared/contracts.ts";
import type { AgentView, ConversationDestination, ConversationView } from "../shared/contracts.ts";
import { api, errorMessage, idResponse, noContent, write } from "./api.ts";
import { Field, Modal } from "./components.tsx";

export type CollaborationOptions = z.infer<typeof collaborationOptionsSchema>;
export type Workspace = z.infer<typeof workspaceViewSchema>;
type WorkspaceDetail = z.infer<typeof workspaceDetailSchema>;
type Member = z.infer<typeof memberViewSchema>;
type SharedAgent = Extract<WorkspaceDetail["agents"][number], { instructions: string }>;

export function destinationKey(destination?: ConversationDestination) {
  return destination?.scope === "workspace" ? destination.workspaceId : destination?.scope ?? "";
}

export function destinationFromKey(key: string): ConversationDestination | undefined {
  if (!key) return undefined;
  if (key === "private" || key === "shared") return { scope: key };
  return { scope: "workspace", workspaceId: key };
}

export function DestinationSelect({ label, value, options, workspaces, onChange, inherit }: {
  label: string; value: string; options: CollaborationOptions; workspaces: Workspace[];
  onChange: (value: string) => void; inherit?: boolean;
}) {
  return <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
    {inherit && <option value="">Server default ({options.defaultScope})</option>}
    <option value="private">Private conversation</option>
    {options.shared && <option value="shared">Shared conversation</option>}
    {options.workspaces && workspaces.map((workspace) => <option key={workspace.id} value={workspace.id}>Team: {workspace.name}</option>)}
    {value && value !== "private" && !(value === "shared" ? options.shared :
      options.workspaces && workspaces.some((workspace) => workspace.id === value)) &&
      <option value={value} disabled>Unavailable destination</option>}
  </select>;
}

function RuleSelect({ label, value, onChange }: {
  label: string; value: boolean | undefined; onChange: (value: boolean | undefined) => void;
}) {
  return <Field label={label}><select value={value === undefined ? "" : String(value)}
    onChange={(event) => onChange(event.target.value ? event.target.value === "true" : undefined)}>
    <option value="">Inherit policy</option><option value="false">Owner only</option><option value="true">Allow eligible members</option>
  </select></Field>;
}

function MemberList({ members, busy, remove }: { members: Member[]; busy: boolean; remove?: (id: string) => void }) {
  return <ul className="collaboration-list">{members.map((member) => <li key={member.id}>
    <span>{member.username} <small className="muted">({member.role})</small></span>
    {remove && <button type="button" className="button secondary small-button" disabled={busy}
      aria-label={`Remove ${member.username}`} onClick={() => remove(member.id)}>Remove</button>}
  </li>)}</ul>;
}

export function ConversationSharing({ conversation, options, onClose, onUpdated }: {
  conversation: ConversationView; options: CollaborationOptions; onClose: () => void; onUpdated: () => Promise<unknown>;
}) {
  const info = conversation.collaboration;
  const workspace = info?.scope === "workspace";
  const [moderation, setModeration] = useState(info?.memberModeration);
  const [members, setMembers] = useState<Member[]>([]);
  const [username, setUsername] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const base = `/api/conversations/${conversation.id}`;
  const load = useCallback(async () => {
    const result = await api(`${base}/members`, z.object({ members: z.array(memberViewSchema) }));
    setMembers(result.members);
  }, [base]);
  useEffect(() => {
    if (info?.scope === "shared") load().catch((failure: unknown) => setError(errorMessage(failure)));
  }, [info?.scope, load]);
  async function perform(action: () => Promise<unknown>) {
    setBusy(true); setError("");
    try { await action(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }
  function save(shared: boolean) {
    void perform(async () => {
      await write(`${base}/sharing`, "PUT", noContent, { shared, ...(shared ? { memberModeration: moderation } : {}) });
      if (!shared) { setMembers([]); setModeration(undefined); }
      await onUpdated();
    });
  }
  const shared = info?.scope !== "private";
  return <Modal title={workspace ? "Conversation permissions" : "Conversation sharing"} onClose={onClose}>
    <div className="form-stack">
      {error && <p className="form-error" role="alert">{error}</p>}
      <p className="muted">{workspace ? "Members of this team can read and send messages. Workspace policy applies unless you override it here." :
        "Members can see the entire conversation and tool activity, including earlier turns. Their turns use your model connection and may incur charges."}</p>
      {options.memberModeration && <RuleSelect label="Approve tools and cancel runs" value={moderation} onChange={setModeration} />}
      <div className="button-group">
        {(workspace ? options.workspaces : options.shared) && <button className="button primary" disabled={busy} onClick={() => save(true)}>
          {shared ? "Save permissions" : "Enable sharing"}</button>}
        {!workspace && shared && <button className="button secondary" disabled={busy} onClick={() => save(false)}>Make private</button>}
      </div>
      {!workspace && shared && <>
        <form className="form-stack" onSubmit={(event) => {
          event.preventDefault();
          void perform(async () => {
            await write(`${base}/members`, "PUT", noContent, { username });
            setUsername(""); await load();
          });
        }}>
          <Field label="Octopi username"><input value={username} maxLength={80} required onChange={(event) => setUsername(event.target.value)} /></Field>
          <button className="button secondary align-start" disabled={busy || !options.shared}>Add conversation member</button>
        </form>
        <MemberList members={members} busy={busy} remove={(id) => void perform(async () => {
          await write(`${base}/members/${id}`, "DELETE", noContent); await load();
        })} />
      </>}
    </div>
  </Modal>;
}

function AgentEdit({ agent, busy, save, onClose }: {
  agent: SharedAgent; busy: boolean; save: (value: z.infer<typeof sharedAgentEditSchema>) => void; onClose: () => void;
}) {
  const [name, setName] = useState(agent.name);
  const [description, setDescription] = useState(agent.description);
  const [instructions, setInstructions] = useState(agent.instructions);
  return <div className="settings-card"><h3>Edit {agent.name}</h3>
    <form className="form-stack" onSubmit={(event) => { event.preventDefault(); save({ name, description, instructions }); }}>
      <Field label="Shared agent name"><input value={name} maxLength={80} required onChange={(event) => setName(event.target.value)} /></Field>
      <Field label="Shared agent description"><textarea value={description} maxLength={500} onChange={(event) => setDescription(event.target.value)} /></Field>
      <Field label="Shared agent instructions"><textarea value={instructions} maxLength={32_000} required onChange={(event) => setInstructions(event.target.value)} /></Field>
      <div className="button-group"><button className="button primary" disabled={busy}>Save shared agent</button>
        <button className="button secondary" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  </div>;
}

function WorkspaceContent({ id, agents, options, onCreate, onUpdated }: {
  id: string; agents: AgentView[]; options: CollaborationOptions;
  onCreate: (agentId: string, destination: ConversationDestination) => void; onUpdated: () => Promise<void>;
}) {
  const [detail, setDetail] = useState<WorkspaceDetail>();
  const [name, setName] = useState("");
  const [moderation, setModeration] = useState<boolean>();
  const [agentEditing, setAgentEditing] = useState<boolean>();
  const [username, setUsername] = useState("");
  const [role, setRole] = useState<z.infer<typeof workspaceRoleSchema>>("member");
  const [publishing, setPublishing] = useState("");
  const [editing, setEditing] = useState<SharedAgent>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const base = `/api/workspaces/${id}`;
  const load = useCallback(async () => {
    const result = await api(base, workspaceDetailSchema);
    setDetail(result); setName(result.workspace.name);
    setModeration(result.workspace.rules.memberModeration); setAgentEditing(result.workspace.rules.memberAgentEditing);
  }, [base]);
  useEffect(() => { load().catch((failure: unknown) => setError(errorMessage(failure))); }, [load]);
  async function perform(action: () => Promise<unknown>) {
    setBusy(true); setError("");
    try { await action(); await load(); await onUpdated(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }
  const owner = detail?.workspace.owner;
  return <>
    {error && <p className="form-error" role="alert">{error}</p>}
    {!detail ? !error && <p className="muted">Loading workspace...</p> : <div className="settings-grid">
      <section className="settings-card"><h2>{detail.workspace.name}</h2>
        {owner && options.workspaces && <form className="form-stack" onSubmit={(event) => {
          event.preventDefault();
          void perform(() => write(base, "PUT", idResponse, { name, rules: { memberModeration: moderation, memberAgentEditing: agentEditing } }));
        }}>
          <Field label="Workspace name"><input value={name} maxLength={80} required onChange={(event) => setName(event.target.value)} /></Field>
          {options.memberModeration && <RuleSelect label="Approve tools and cancel runs" value={moderation} onChange={setModeration} />}
          {options.memberAgentEditing && <RuleSelect label="Edit shared agent definitions" value={agentEditing} onChange={setAgentEditing} />}
          <button className="button primary align-start" disabled={busy}>Save workspace policy</button>
        </form>}
        <h3>Members</h3>
        {owner && options.workspaces && <form className="form-stack" onSubmit={(event) => {
          event.preventDefault();
          void perform(async () => { await write(`${base}/members`, "PUT", noContent, { username, role }); setUsername(""); });
        }}>
          <Field label="Team member username"><input value={username} maxLength={80} required onChange={(event) => setUsername(event.target.value)} /></Field>
          <Field label="Team role"><select value={role} onChange={(event) => setRole(workspaceRoleSchema.parse(event.target.value))}>
            <option value="member">Member</option><option value="editor">Agent editor (if policy allows)</option>
          </select></Field>
          <button className="button secondary align-start" disabled={busy}>Add or update team member</button>
        </form>}
        <MemberList members={detail.members} busy={busy} {...(owner ? { remove: (memberId: string) => void perform(() =>
          write(`${base}/members/${memberId}`, "DELETE", noContent)) } : {})} />
      </section>
      <section className="settings-card"><h2>Shared agents</h2>
        <p className="muted small">Published agents use the owner's model and tools. Team members can see conversation history and tool output. Edits affect new conversations only.</p>
        {owner && options.workspaces && <form className="form-stack" onSubmit={(event) => {
          event.preventDefault();
          void perform(() => write(`${base}/agents`, "POST", idResponse, { agentId: publishing }));
        }}>
          <Field label="Personal agent to publish"><select value={publishing} onChange={(event) => setPublishing(event.target.value)}>
            <option value="">Choose an agent</option>{agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select></Field>
          <button className="button primary align-start" disabled={busy || !publishing}>Publish agent</button>
        </form>}
        <ul className="collaboration-list">{detail.agents.map((agent) => <li key={agent.id}>
          <span>{agent.name} <small className="muted">({agent.model})</small></span>
          <div className="button-group">
            <button className="button secondary small-button" disabled={!options.workspaces}
              onClick={() => onCreate(agent.id, { scope: "workspace", workspaceId: id })}>Start team conversation</button>
            {detail.workspace.canEditAgents && "instructions" in agent &&
              <button className="button secondary small-button" onClick={() => setEditing(agent)}>Edit agent</button>}
            {owner && <button className="button secondary small-button" disabled={busy}
              onClick={() => void perform(() => write(`${base}/agents/${agent.id}`, "DELETE", noContent))}>Unpublish</button>}
          </div>
        </li>)}</ul>
        {editing && detail.workspace.canEditAgents && <AgentEdit key={editing.id} agent={editing} busy={busy} onClose={() => setEditing(undefined)}
          save={(changes) => void perform(async () => {
            await write(`${base}/agents/${editing.id}`, "PUT", noContent, changes); setEditing(undefined);
          })} />}
      </section>
    </div>}
  </>;
}

export function WorkspacesPanel({ workspaces, agents, options, onCreate, onUpdated }: {
  workspaces: Workspace[]; agents: AgentView[]; options: CollaborationOptions;
  onCreate: (agentId: string, destination: ConversationDestination) => void; onUpdated: () => Promise<void>;
}) {
  const [selected, setSelected] = useState("");
  const [refreshCount, setRefreshCount] = useState(0);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = workspaces.some((workspace) => workspace.id === selected) ? selected : workspaces[0]?.id;
  async function perform(action: () => Promise<void>) {
    setBusy(true); setError("");
    try { await action(); await onUpdated(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }
  return <div className="settings-page">
    <div className="page-heading"><div><span className="eyebrow">WORK TOGETHER</span><h1>Team workspaces</h1>
      <p>Use shared agents and collaborate in live conversations.</p></div>
      <button className="button secondary" disabled={busy} onClick={() => void perform(async () => {
        setRefreshCount((count) => count + 1);
      })}>Refresh workspaces</button>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <section className="settings-card form-stack">
      {options.workspaces && <form className="form-stack" onSubmit={(event) => {
        event.preventDefault();
        void perform(async () => {
          const result = await write("/api/workspaces", "POST", idResponse, { name });
          setName(""); setSelected(result.id);
        });
      }}><Field label="New workspace name"><input value={name} maxLength={80} required onChange={(event) => setName(event.target.value)} /></Field>
        <button className="button primary align-start" disabled={busy}>Create workspace</button></form>}
      {!!workspaces.length && <Field label="Select workspace"><select value={active ?? ""} onChange={(event) => setSelected(event.target.value)}>
        {workspaces.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
      </select></Field>}
    </section>
    {active && <WorkspaceContent key={`${active}:${refreshCount}`} id={active} agents={agents} options={options}
      onCreate={onCreate} onUpdated={onUpdated} />}
  </div>;
}
