import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { z } from "zod";
import {
  ArrowRight, Bot, Cable, ChevronRight, CircleAlert, Download, FileJson,
  Globe, KeyRound, LoaderCircle, Menu, MessageSquare, MonitorSmartphone,
  Package, Pencil, Plus, Search, Settings2, ShieldCheck, Sparkles, Trash2, Upload, Users, X,
} from "lucide-react";
import {
  agentPackageSchema, agentViewSchema, collaborationOptionsSchema, conversationViewSchema, mcpViewSchema,
  preferencesSchema, providerViewSchema, toolViewSchema, userViewSchema, workspaceDetailSchema, workspaceViewSchema,
} from "../shared/contracts.ts";
import type {
  AgentInput, AgentView, ConversationDestination, ConversationView, McpView, Preferences, ProviderView, ToolView, UserView,
} from "../shared/contracts.ts";
import { api, ApiError, errorMessage, idResponse, noContent, write } from "./api.ts";
import { BrandMark, EmptyState, Field, Modal } from "./components.tsx";
import { AgentEditor, McpEditor, ProviderEditor } from "./editors.tsx";
import { ChatPanel } from "./Chat.tsx";
import { AccountPanel } from "./Account.tsx";
import { ConnectionProbe } from "./ConnectionProbe.tsx";
import { FirstAgentWizard } from "./FirstAgentWizard.tsx";
import { destinationFromKey, destinationKey, DestinationSelect, WorkspacesPanel } from "./Collaboration.tsx";
import type { CollaborationOptions, Workspace } from "./Collaboration.tsx";
import { PluginsPanel } from "./Plugins.tsx";

type Section = "chat" | "teams" | "agents" | "plugins" | "connections" | "account";
const sections = [
  { id: "chat" as const, label: "Conversations", icon: MessageSquare },
  { id: "teams" as const, label: "Team workspaces", icon: Users },
  { id: "agents" as const, label: "Agents", icon: Bot },
  { id: "plugins" as const, label: "Plugins", icon: Package },
  { id: "connections" as const, label: "Connections", icon: Cable },
  { id: "account" as const, label: "Account & preferences", icon: Settings2 },
];

function conversationFromUrl(): string | null {
  const parsed = z.string().uuid().safeParse(new URL(window.location.href).searchParams.get("conversation"));
  return parsed.success ? parsed.data : null;
}

function Login({ onLogin, mode }: { onLogin: (user: UserView) => void; mode: "standalone" | "entra" }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      const result = await write("/api/auth/login", "POST", z.object({ user: userViewSchema }), { username, password });
      onLogin(result.user);
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }
  return <div className="login-page"><section className="login-story">
    <div className="brand"><span className="brand-icon"><BrandMark /></span><span>octopi<span className="brand-period">.</span></span></div>
    <div><span className="eyebrow">THE OPEN AGENT WORKSPACE</span><h1>A home for your agents.<br /><span>A bridge to everywhere.</span></h1>
      <p>Your models, your tools, your conversations.<br />An extensible harness that goes where you do.</p>
      <div className="login-capabilities"><span><Bot size={17} />Provider-neutral by design</span><span><ShieldCheck size={17} />Your keys. Your server.</span><span><MonitorSmartphone size={17} />Built for every screen</span></div>
    </div><span className="login-footer">OCTOPI / AGENT HARNESS FRAMEWORK</span>
  </section><section className="login-form-area"><div className="login-card"><span className="eyebrow"><span className="status-dot" />YOUR PRIVATE WORKSPACE</span>
    <h2>Welcome to Octopi</h2><p>Sign in to pick up where you left off.</p>
    {mode === "entra" ? <form className="form-stack" onSubmit={(event) => {
      event.preventDefault();
      const email = new FormData(event.currentTarget).get("email");
      if (typeof email !== "string" || !email) return;
      const query = new URLSearchParams({ email });
      const conversation = conversationFromUrl();
      if (conversation) query.set("conversation", conversation);
      window.location.assign(`/api/auth/entra/start?${query}`);
    }}>
      <Field label="Work email address"><input autoFocus type="email" name="email" autoComplete="username" required maxLength={254} /></Field>
      <button type="submit" className="button primary login-button">Sign in with Microsoft Entra <ArrowRight size={17} /></button>
    </form> : <><form className="form-stack" onSubmit={(event) => { void submit(event); }}>
      <Field label="Username"><input autoFocus autoComplete="username" required maxLength={80} value={username} onChange={(event) => setUsername(event.target.value)} /></Field>
      <Field label="Password"><input type="password" autoComplete="current-password" required maxLength={1_024} value={password} onChange={(event) => setPassword(event.target.value)} /></Field>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="button primary login-button" disabled={busy}>{busy ? <LoaderCircle size={18} className="spin" /> : <>Sign in <ArrowRight size={17} /></>}</button>
    </form>
    <div className="setup-hint"><KeyRound size={16} /><p>First time here? The server operator creates an account with <code>npm run setup</code>.</p></div></>}
  </div></section></div>;
}

export function App() {
  const [user, setUser] = useState<UserView | null>(null);
  const [checking, setChecking] = useState(true);
  const [authMode, setAuthMode] = useState<"standalone" | "entra">();
  const [startupError, setStartupError] = useState("");
  const [section, setSection] = useState<Section>("chat");
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [agents, setAgents] = useState<AgentView[]>([]);
  const [servers, setServers] = useState<McpView[]>([]);
  const [conversations, setConversations] = useState<ConversationView[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [collaboration, setCollaboration] = useState<CollaborationOptions>();
  const [destinationOverride, setDestinationOverride] = useState<string>();
  const [teamAgents, setTeamAgents] = useState<{ workspaceId: string; agents: { id: string; name: string }[] }>();
  const [preferences, setPreferences] = useState<Preferences>({ theme: "dark", defaultAgentId: null });
  const [localTools, setLocalTools] = useState<ToolView[]>([]);
  const [remoteTools, setRemoteTools] = useState<Record<string, ToolView[]>>({});
  const [selectedId, setSelectedId] = useState<string | null>(conversationFromUrl);
  const [newAgentId, setNewAgentId] = useState("");
  const [search, setSearch] = useState("");
  const [drawer, setDrawer] = useState(false);
  const [connectionTab, setConnectionTab] = useState<"models" | "mcp">("models");
  const [editor, setEditor] = useState<"agent" | "provider" | "mcp" | null>(null);
  const [agentDraft, setAgentDraft] = useState<AgentInput | AgentView>();
  const [providerDraft, setProviderDraft] = useState<ProviderView>();
  const [mcpDraft, setMcpDraft] = useState<McpView>();
  const [wizard, setWizard] = useState(false);
  const [probeProviderId, setProbeProviderId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [working, setWorking] = useState<string | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  const [confirmation, setConfirmation] = useState<{ title: string; text: string; action: () => Promise<void> } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const userId = useRef<string | null>(null);
  userId.current = user?.id ?? null;

  const refresh = useCallback(async () => {
    const account = userId.current;
    if (!account) return;
    const [p, a, m, c, t, settings] = await Promise.all([
      api("/api/providers", z.object({ providers: z.array(providerViewSchema) })),
      api("/api/agents", z.object({ agents: z.array(agentViewSchema) })),
      api("/api/mcp", z.object({ servers: z.array(mcpViewSchema) })),
      api("/api/conversations", z.object({ conversations: z.array(conversationViewSchema),
        workspaces: z.array(workspaceViewSchema).optional(), collaboration: collaborationOptionsSchema.optional() })),
      api("/api/tools", z.object({ tools: z.array(toolViewSchema) })),
      api("/api/preferences", preferencesSchema),
    ]);
    if (userId.current !== account) return;
    setProviders(p.providers); setAgents(a.agents); setServers(m.servers);
    setNewAgentId((current) => a.agents.some((item) => item.id === current) ? current : "");
    setConversations(c.conversations); setWorkspaces(c.workspaces ?? []); setCollaboration(c.collaboration);
    setLocalTools(t.tools); setPreferences(settings);
  }, []);
  useEffect(() => {
    let active = true;
    void Promise.allSettled([
      api("/api/auth/mode", z.object({ mode: z.enum(["standalone", "entra"]) })),
      api("/api/auth/me", z.object({ user: userViewSchema })),
    ]).then(([mode, account]) => {
      if (!active) return;
      if (mode.status === "fulfilled") setAuthMode(mode.value.mode);
      if (account.status === "fulfilled") setUser(account.value.user);
      if (mode.status === "rejected") {
        const failure: unknown = mode.reason;
        setStartupError(failure instanceof ApiError && (failure.status === 404 || failure.status === 401)
          ? "This server did not provide the sign-in mode. Rebuild and restart Octopi, then reload this page."
          : `Could not check the server's sign-in mode: ${errorMessage(failure)}`);
      } else if (account.status === "rejected") {
        const failure: unknown = account.reason;
        if (!(failure instanceof ApiError && failure.status === 401)) setStartupError(errorMessage(failure));
      }
      setChecking(false);
    });
    const unauthorized = () => { userId.current = null; setUser(null); };
    const connected = () => setOnline(navigator.onLine);
    window.addEventListener("octopi:unauthorized", unauthorized);
    window.addEventListener("online", connected); window.addEventListener("offline", connected);
    return () => {
      active = false;
      window.removeEventListener("octopi:unauthorized", unauthorized);
      window.removeEventListener("online", connected); window.removeEventListener("offline", connected);
    };
  }, []);
  useEffect(() => {
    setProviders([]); setAgents([]); setServers([]); setConversations([]); setRemoteTools({});
    setWorkspaces([]); setCollaboration(undefined); setDestinationOverride(undefined); setTeamAgents(undefined);
    setEditor(null); setConfirmation(null); setWizard(false); setProbeProviderId(null); setError("");
    if (user) refresh().catch((failure: unknown) => setError(errorMessage(failure)));
  }, [user, refresh]);
  useEffect(() => {
    document.documentElement.dataset.theme = preferences.theme;
  }, [preferences.theme]);
  const destinationValue = destinationOverride ?? (destinationKey(preferences.conversationDestination) || collaboration?.defaultScope || "private");
  const target = destinationFromKey(destinationValue);
  const targetWorkspaceId = target?.scope === "workspace" && collaboration?.workspaces &&
    workspaces.some((workspace) => workspace.id === target.workspaceId) ? target.workspaceId : undefined;
  useEffect(() => {
    if (!targetWorkspaceId) return;
    let current = true;
    api(`/api/workspaces/${targetWorkspaceId}`, workspaceDetailSchema).then((result) => {
      if (current) setTeamAgents({ workspaceId: targetWorkspaceId, agents: result.agents });
    }).catch((failure: unknown) => { if (current) setError(errorMessage(failure)); });
    return () => { current = false; };
  }, [targetWorkspaceId, workspaces]);

  async function perform(action: () => Promise<void>, label = "saving"): Promise<boolean> {
    setWorking(label); setError("");
    try { await action(); return true; }
    catch (failure) { setError(errorMessage(failure)); return false; }
    finally { setWorking(null); }
  }
  function navigate(target: Section) { setSection(target); setDrawer(false); setError(""); }
  function selectConversation(id: string | null) {
    setSelectedId(id); navigate("chat");
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("conversation", id); else url.searchParams.delete("conversation");
    window.history.replaceState(null, "", url);
  }
  function createConversation(agentId: string, destination: ConversationDestination = { scope: target?.scope === "shared" ? "shared" : "private" }) {
    void perform(async () => {
      const result = await write("/api/conversations", "POST", idResponse, { agentId, destination });
      await refresh(); selectConversation(result.id);
    }, "conversation");
  }
  function signOut() {
    void perform(async () => {
      await write("/api/auth/logout", "POST", noContent);
      userId.current = null; setUser(null); setSelectedId(null);
      window.history.replaceState(null, "", window.location.pathname);
    });
  }
  function deleteResource(path: string, title: string, text: string, after?: () => void) {
    setConfirmation({ title, text, action: async () => {
      await write(path, "DELETE", noContent); after?.(); await refresh();
    } });
  }
  function newAgent() { setAgentDraft(undefined); setEditor("agent"); }
  async function importPackage(file: File) {
    if (file.size > 256 * 1_024) throw new Error("Agent packages must be smaller than 256 KiB.");
    const value = agentPackageSchema.parse(JSON.parse(await file.text()));
    setAgentDraft({ ...value.agent, providerId: providers[0]?.id ?? "", enabledTools: [] });
    setEditor("agent");
  }
  const allTools = [...new Map([...localTools, ...servers.flatMap(({ id }) => remoteTools[id] ?? [])].map((tool) => [tool.name, tool])).values()];
  const availableAgents = target?.scope === "workspace" ?
    (targetWorkspaceId && teamAgents?.workspaceId === targetWorkspaceId ? teamAgents.agents : []) : agents;
  const preferredAgent = [newAgentId, preferences.defaultAgentId].find((id) => availableAgents.some((agent) => agent.id === id)) ??
    availableAgents[0]?.id ?? "";
  const destinationAvailable = target?.scope === "private" || (target?.scope === "shared" ? collaboration?.shared : !!targetWorkspaceId);
  const enabledSections = sections.filter((item) => item.id !== "teams" || collaboration?.workspaces || workspaces.length);
  const currentLabel = sections.find((item) => item.id === section)?.label;
  const filtered = conversations.filter((item) => `${item.title} ${item.agentName}`.toLowerCase().includes(search.toLowerCase()));
  const probeProvider = providers.find((provider) => provider.id === probeProviderId);
  const banner = error || startupError;

  if (checking) return <div className="boot-screen"><span className="brand-icon"><BrandMark /></span><LoaderCircle className="spin" size={20} /></div>;
  if (!user) return <>{authMode && <Login mode={authMode} onLogin={(account) => {
    setStartupError(""); setSelectedId(conversationFromUrl()); setUser(account);
  }} />}{banner && <div className="login-global-error" role="alert">{banner}</div>}</>;
  const displayName = user.profile?.displayName ?? user.username;
  return <div className="app-shell">
    <nav className="nav-rail" aria-label="Main navigation"><button className="rail-brand" aria-label="Octopi home" onClick={() => selectConversation(null)}><BrandMark /></button>
      <div className="rail-links">{enabledSections.map((item) => <button key={item.id} className={`rail-button ${section === item.id ? "active" : ""}`}
        title={item.label} aria-label={item.label} aria-current={section === item.id ? "page" : undefined} onClick={() => navigate(item.id)}><item.icon size={21} /></button>)}</div>
      <button className="user-avatar" title={displayName} aria-label="Your account" onClick={() => navigate("account")}>{displayName.slice(0, 1).toUpperCase()}</button>
    </nav>
    {drawer && <button className="drawer-overlay" aria-label="Close navigation" onClick={() => setDrawer(false)} />}
    <aside className={`workspace-sidebar ${drawer ? "open" : ""}`}>
      <div className="sidebar-brand">octopi<span>.</span><span className="version-badge">FRAMEWORK</span><button className="icon-button mobile-only" aria-label="Close menu" onClick={() => setDrawer(false)}><X size={18} /></button></div>
      <div className="workspace-label"><span className="workspace-avatar">{displayName.slice(0, 1).toUpperCase()}</span><div><strong>Personal workspace</strong><small>{displayName}</small></div><ChevronRight size={15} /></div>
      <div className="new-conversation">
        {collaboration && (collaboration.shared || collaboration.workspaces || destinationValue !== "private") &&
          <DestinationSelect label="New conversation destination" value={destinationValue} options={collaboration} workspaces={workspaces}
            onChange={(value) => { setDestinationOverride(value); setNewAgentId(""); }} />}
        <select aria-label="Agent for new conversation" value={preferredAgent} onChange={(event) => setNewAgentId(event.target.value)}>
          {!availableAgents.length && <option value="">{target?.scope === "workspace" ? "No shared agents available" : "Create an agent first"}</option>}
          {availableAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select><button className="button secondary" disabled={!preferredAgent || !destinationAvailable || !!working}
          onClick={() => createConversation(preferredAgent, target)}><Plus size={16} />New conversation</button></div>
      <div className="sidebar-section-heading"><span>CONVERSATIONS</span><span>{conversations.length}</span></div>
      {!!conversations.length && <label className="search-field"><Search size={14} /><input placeholder="Find a conversation" aria-label="Search conversations" value={search} onChange={(event) => setSearch(event.target.value)} /></label>}
      <div className="conversation-list">{filtered.map((conversation) => <div className={`conversation-row ${selectedId === conversation.id && section === "chat" ? "selected" : ""}`} key={conversation.id}>
        <button className="conversation-select" onClick={() => selectConversation(conversation.id)}><MessageSquare size={15} /><span><strong>{conversation.title}</strong><small>
          {conversation.agentName}{conversation.collaboration?.scope === "shared" ? " / Shared" :
            conversation.collaboration?.scope === "workspace" ? ` / ${workspaces.find((w) => w.id === conversation.collaboration?.workspaceId)?.name ?? "Team"}` : ""}
          {conversation.activeRunId ? " / Running" : ""}</small></span></button>
        {conversation.collaboration?.owner !== false && <button className="icon-button conversation-delete" title="Delete conversation" aria-label={`Delete ${conversation.title}`} onClick={() => deleteResource(`/api/conversations/${conversation.id}`, "Delete conversation?",
          "This removes the conversation and its run history from the server.", () => { if (selectedId === conversation.id) selectConversation(null); })}><Trash2 size={13} /></button>}
      </div>)}{!conversations.length && <p className="sidebar-empty">Your conversations will appear here.<br />Start something good.</p>}</div>
      <div className="sidebar-bottom"><span className="connection-icon"><MonitorSmartphone size={18} /></span><div><strong>Pick up on any device</strong><p>One account. Every conversation.</p></div></div>
      <div className="server-state"><span className={`status-dot ${online ? "" : "offline"}`} />{online ? "Connected to your server" : "You're offline"}</div>
    </aside>
    <main className="main-area"><header className="topbar"><button className="icon-button mobile-only" aria-label="Open menu" onClick={() => setDrawer(true)}><Menu size={21} /></button>
      <div className="breadcrumb"><span>Workspace</span><ChevronRight size={13} /><strong>{currentLabel}</strong></div>
      <span className="cross-device-badge"><MonitorSmartphone size={15} />Cross-device ready</span><button className="topbar-user" onClick={() => navigate("account")}><span className="status-dot" />{displayName}</button>
    </header>
      {!online && <div className="offline-banner" role="status">You are offline. New requests need a connection; private API responses are not stored in the offline cache.</div>}
      {banner && <div className="global-error" role="alert"><CircleAlert size={16} /><span>{banner}</span>
        <button className="icon-button" aria-label="Dismiss error" onClick={() => { if (error) setError(""); else setStartupError(""); }}><X size={16} /></button></div>}
      <div className={`page-content ${section === "chat" ? "chat-content" : ""}`}>
        {section === "chat" && <ChatPanel key={user.id} conversationId={selectedId} agents={agents} hasProviders={providers.some((provider) => provider.hasKey)}
          hasVerifiedProvider={providers.some((provider) => provider.verification?.status === "verified")}
          onSetup={() => setWizard(true)} onCreate={createConversation} onUpdated={refresh} collaboration={collaboration} />}
        {section === "teams" && collaboration && <WorkspacesPanel workspaces={workspaces} agents={agents} options={collaboration}
          onCreate={createConversation} onUpdated={refresh} />}
        {section === "plugins" && <PluginsPanel key={user.id} providers={providers} onUpdated={refresh} onOpen={selectConversation}
          onConnections={(tab) => { setConnectionTab(tab); navigate("connections"); }} />}
        {section === "agents" && <div className="settings-page"><div className="page-heading"><div><span className="eyebrow">PURPOSE-BUILT INTELLIGENCE</span><h1>Your agents</h1><p>Define once. Talk anywhere. Keep control.</p></div>
          <div className="button-group"><button className="button secondary" onClick={() => setWizard(true)}>Guided setup</button><button className="button secondary" disabled={!providers.length} onClick={() => fileInput.current?.click()}><Upload size={15} />Import</button>
            <button className="button primary" disabled={!providers.length} onClick={newAgent}><Plus size={16} />Create agent</button></div></div>
          <input ref={fileInput} className="visually-hidden" type="file" accept=".json,application/json" aria-label="Import agent package" onChange={(event) => {
            const file = event.target.files?.[0]; event.target.value = "";
            if (file) void perform(() => importPackage(file));
          }} />
          {!providers.length ? <EmptyState title="A model is the first ingredient" description="Connect a provider before creating your first agent."><button className="button primary" onClick={() => navigate("connections")}><Plus size={16} />Connect a model</button></EmptyState> :
            !agents.length ? <EmptyState title="Make room for your first agent" description="Give it a purpose, choose a model, and decide which tools it can use."><button className="button primary" onClick={newAgent}><Plus size={16} />Create agent</button></EmptyState> :
              <div className="agent-grid">{agents.map((agent, index) => <article className={`agent-card color-${index % 4}`} key={agent.id}>
                <div className="card-top"><span className="agent-avatar large"><Bot size={25} /></span><div className="button-group">
                  <button className="icon-button" aria-label={`Edit ${agent.name}`} onClick={() => { setAgentDraft(agent); setEditor("agent"); }}><Pencil size={15} /></button>
                  <button className="icon-button danger-hover" aria-label={`Delete agent ${agent.name}`} onClick={() => deleteResource(`/api/agents/${agent.id}`, "Delete agent?", "Existing conversations keep their saved agent configuration.")}><Trash2 size={15} /></button>
                </div></div><h2>{agent.name}</h2><p className="agent-description">{agent.description || "Ready for your next conversation."}</p>
                <div className="agent-meta"><span><Sparkles size={13} />{agent.model}</span><span>{agent.enabledTools.length} tools enabled</span></div>
                <div className="card-divider" /><div className="agent-card-footer"><button className="text-link" onClick={() => createConversation(agent.id)}>Start conversation <ArrowRight size={15} /></button>
                  <div className="button-group"><a className="icon-button" href={`/api/agents/${agent.id}/export?format=json`} title="Export agent JSON" aria-label={`Export ${agent.name} JSON`}><FileJson size={16} /></a>
                    <a className="icon-button" href={`/api/agents/${agent.id}/export?format=skill`} title="Export SKILL.md" aria-label={`Export ${agent.name} skill`}><Download size={16} /></a></div>
                </div>
              </article>)}</div>}
          <div className="info-strip"><ShieldCheck size={18} /><div><strong>Portable by design</strong><p>Export an agent package or SKILL.md. Credentials are never included. Imports require your own connection and tool mapping.</p></div></div>
        </div>}
        {section === "connections" && <div className="settings-page"><div className="page-heading"><div><span className="eyebrow">BRING YOUR OWN POSSIBILITIES</span><h1>Connections</h1><p>Models for intelligence. MCP for tools and data.</p></div>
          <span className="tag accent"><ShieldCheck size={13} />Encrypted at rest</span></div>
          <div className="tab-bar" role="tablist" aria-label="Connection types"><button role="tab" aria-selected={connectionTab === "models"} className={connectionTab === "models" ? "selected" : ""} onClick={() => setConnectionTab("models")}><Sparkles size={16} />Model providers <span>{providers.length}</span></button>
            <button role="tab" aria-selected={connectionTab === "mcp"} className={connectionTab === "mcp" ? "selected" : ""} onClick={() => setConnectionTab("mcp")}><Cable size={16} />MCP & data sources <span>{servers.length}</span></button></div>
          <div className="section-heading"><div><h2>{connectionTab === "models" ? "Your model providers" : "Tools & data connections"}</h2>
            <p className="muted small">{connectionTab === "models" ? "OpenAI, Copilot, Claude, Grok, Muse, and custom BYOK endpoints." : "Connect remote MCP servers, discover tools, then enable them on an agent."}</p></div>
            <button className="button primary" onClick={() => {
              if (connectionTab === "models") { setProviderDraft(undefined); setEditor("provider"); } else { setMcpDraft(undefined); setEditor("mcp"); }
            }}><Plus size={16} />{connectionTab === "models" ? "Connect model" : "Connect MCP"}</button></div>
          {connectionTab === "models" ? providers.length ? <div className="connection-grid">{providers.map((provider) => <article className="connection-card" key={provider.id}>
            <div className="card-top"><span className={`provider-icon ${provider.kind}`}><Sparkles size={22} /></span><span className="tag subtle">{provider.protocol === "copilot" ? "SDK" : provider.protocol.toUpperCase()}</span></div>
            <h3>{provider.name}</h3><p className="connection-endpoint" title={provider.baseUrl}>{provider.protocol === "copilot" ? "Isolated GitHub Copilot runtime" : provider.baseUrl}</p>
            <div className="connection-model"><span>Default model</span><code>{provider.defaultModel}</code></div>
            <div className="verification-state">
              <span className={`tag ${provider.verification?.status === "verified" ? "accent" : "subtle"}`}>
                {provider.verification?.status === "verified" ? "Model verified" : provider.verification?.status === "failed" ? "Verification failed" : "Not verified"}
              </span>
              <button className="button secondary small-button" onClick={() => setProbeProviderId(provider.id)}>Verify model</button>
            </div>
            <div className="connection-card-footer"><span className="credential-state"><KeyRound size={13} />{provider.hasKey ? "Credential saved" : "No credential saved"}</span><div className="button-group">
              <button className="icon-button" aria-label={`Edit connection ${provider.name}`} onClick={() => { setProviderDraft(provider); setEditor("provider"); }}><Pencil size={15} /></button>
              <button className="icon-button danger-hover" aria-label={`Delete connection ${provider.name}`} onClick={() => deleteResource(`/api/providers/${provider.id}`, "Remove model connection?", "Connections in use by agents or conversations cannot be removed.")}><Trash2 size={15} /></button>
            </div></div>
          </article>)}</div> : <EmptyState title="Every agent needs a model" description="Use your own account, key, and model ID. Nothing is connected until you configure it."><button className="button secondary" onClick={() => { setProviderDraft(undefined); setEditor("provider"); }}><Plus size={15} />Add your first connection</button></EmptyState> :
            servers.length ? <div className="connection-grid">{servers.map((server) => <article className="connection-card" key={server.id}>
              <div className="card-top"><span className="connection-icon large"><Cable size={23} /></span><span className="tag subtle">STREAMABLE HTTP</span></div><h3>{server.name}</h3><p className="connection-endpoint" title={server.url}>{server.url}</p>
              <div className="connection-model"><span>Available tools</span><strong>{remoteTools[server.id] ? `${remoteTools[server.id]?.length} discovered` : "Not discovered yet"}</strong></div>
              <button className="button secondary full-width" disabled={!!working} onClick={() => {
                void perform(async () => {
                  const result = await write(`/api/mcp/${server.id}/tools`, "POST", z.object({ tools: z.array(toolViewSchema) }));
                  setRemoteTools((current) => ({ ...current, [server.id]: result.tools }));
                }, `discover-${server.id}`);
              }}>{working === `discover-${server.id}` ? <LoaderCircle className="spin" size={15} /> : <Search size={15} />}Discover tools</button>
              <div className="connection-card-footer"><span className="credential-state"><ShieldCheck size={13} />Approval per call</span><div className="button-group">
                <button className="icon-button" aria-label={`Edit MCP ${server.name}`} onClick={() => { setMcpDraft(server); setEditor("mcp"); }}><Pencil size={15} /></button>
                {!server.managedByPlugin && <button className="icon-button danger-hover" aria-label={`Delete MCP ${server.name}`} onClick={() => deleteResource(`/api/mcp/${server.id}`, "Remove MCP server?", "Agents with tools from this server will need to be reconfigured.", () => setRemoteTools((current) => {
                  const next = { ...current }; delete next[server.id]; return next;
                }))}><Trash2 size={15} /></button>}
              </div></div>
              {!!remoteTools[server.id]?.length && <details className="discovered-tools"><summary>View tools</summary>{remoteTools[server.id]?.map((tool) => <p key={tool.name}><strong>{tool.displayName}</strong><small>{tool.description}</small></p>)}</details>}
            </article>)}</div> : <EmptyState title="Give your agents a connection to the world" description="MCP servers can expose search, documents, databases, and actions. Credentials remain on your server." />}
          <div className="info-strip"><Globe size={18} /><div><strong>Your endpoints. Your boundaries.</strong><p>Custom model and MCP origins must be allowed by the server operator. Muse is configurable through a supported API protocol, not an assumed vendor integration.</p></div></div>
        </div>}
        {section === "account" && authMode && <AccountPanel user={user} preferences={preferences} agents={agents}
          collaboration={collaboration} workspaces={workspaces} authMode={authMode}
          onPreferences={(settings) => { setPreferences(settings); setDestinationOverride(undefined); }} onSignOut={signOut} />}
      </div>
    </main>
    {wizard && <FirstAgentWizard providers={providers} tools={allTools} onUpdated={refresh} onClose={() => setWizard(false)} onComplete={(id) => {
      setWizard(false); selectConversation(id); void perform(refresh);
    }} />}
    {probeProvider && <Modal title={`Verify ${probeProvider.name}`} onClose={() => setProbeProviderId(null)}>
      <ConnectionProbe key={probeProvider.id} provider={probeProvider} onUpdated={refresh} />
    </Modal>}
    {editor === "provider" && <ProviderEditor {...(providerDraft ? { initial: providerDraft } : {})} onClose={() => setEditor(null)} onSave={async (input, id) => {
      await write(id ? `/api/providers/${id}` : "/api/providers", id ? "PUT" : "POST", idResponse, input); await refresh();
    }} />}
    {editor === "agent" && <AgentEditor {...(agentDraft ? { initial: agentDraft } : {})} providers={providers} tools={allTools} onClose={() => setEditor(null)} onSave={async (input, id) => {
      await write(id ? `/api/agents/${id}` : "/api/agents", id ? "PUT" : "POST", idResponse, input); await refresh();
    }} />}
    {editor === "mcp" && <McpEditor {...(mcpDraft ? { initial: mcpDraft } : {})} onClose={() => setEditor(null)} onSave={async (input, id) => {
      await write(id ? `/api/mcp/${id}` : "/api/mcp", id ? "PUT" : "POST", idResponse, input); await refresh();
    }} />}
    {confirmation && <Modal title={confirmation.title} onClose={() => setConfirmation(null)}><p className="muted">{confirmation.text}</p>
      {error && <p className="form-error" role="alert">{error}</p>}<div className="form-actions"><button className="button secondary" onClick={() => setConfirmation(null)}>Keep it</button>
        <button className="button danger" disabled={!!working} onClick={() => {
          void perform(confirmation.action).then((success) => { if (success) setConfirmation(null); });
        }}>{working ? <LoaderCircle size={16} className="spin" /> : <Trash2 size={16} />}Delete</button></div></Modal>}
  </div>;
}
