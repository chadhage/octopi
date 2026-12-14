import { useEffect, useState } from "react";
import { Download, Package, Upload } from "lucide-react";
import type { ProviderView } from "../shared/contracts.ts";
import { maxPluginBytes, pluginIndexSchema, pluginManifestSchema } from "../shared/plugins.ts";
import type { PluginManifest } from "../shared/plugins.ts";
import { api, errorMessage, idResponse, noContent, write } from "./api.ts";
import { Field, Modal } from "./components.tsx";
import type { z } from "zod";

type Index = z.infer<typeof pluginIndexSchema>;

function Capabilities({ manifest }: { manifest: PluginManifest }) {
  return <ul>
    {manifest.skills.map((skill) => <li key={`skill:${skill.id}`}><details><summary>Skill: {skill.name}</summary><p>{skill.instructions}</p></details></li>)}
    {manifest.agents.map((agent) => <li key={`agent:${agent.id}`}><details><summary>Agent: {agent.name}</summary>
      <p>{agent.instructions}</p>{agent.skills.length > 0 && <p>Packaged skills: {agent.skills.join(", ")}</p>}
    </details></li>)}
    {manifest.connections.map((connection) => <li key={connection.id}>MCP: {connection.name} ({connection.url})
      {connection.tools.length > 0 && <p>Tools: {connection.tools.join(", ")}</p>}</li>)}
    {manifest.tools.map((tool) => <li key={`tool:${tool}`}>Server tool: {tool}</li>)}
  </ul>;
}

export function PluginsPanel({ providers, onUpdated, onOpen, onConnections }: {
  providers: ProviderView[]; onUpdated: () => Promise<void>; onOpen: (id: string) => void;
  onConnections: (tab: "models" | "mcp") => void;
}) {
  const [index, setIndex] = useState<Index>();
  const [preview, setPreview] = useState<PluginManifest>();
  const [removing, setRemoving] = useState<Index["installed"][number]>();
  const [search, setSearch] = useState("");
  const [provider, setProvider] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const connection = providers.find(({ id }) => id === provider) ?? providers[0];
  useEffect(() => {
    let active = true;
    api("/api/plugins", pluginIndexSchema).then((value) => {
      if (active) setIndex(value);
    }).catch((failure: unknown) => { if (active) setError(errorMessage(failure)); });
    return () => { active = false; };
  }, []);

  async function perform(action: () => Promise<void>) {
    setBusy(true); setError("");
    try { await action(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }
  async function updated() {
    const [value] = await Promise.all([api("/api/plugins", pluginIndexSchema), onUpdated()]);
    setIndex(value);
  }
  function launch(id: string, kind: "skill" | "agent", capabilityId: string) {
    if (!connection) return;
    void perform(async () => {
      const { id: conversationId } = await write(`/api/plugins/${id}/conversations`, "POST", idResponse,
        { kind, capabilityId, providerId: connection.id });
      await onUpdated();
      onOpen(conversationId);
    });
  }
  const found = index?.catalog.filter((manifest) =>
    `${manifest.name} ${manifest.description} ${manifest.id}`.toLowerCase().includes(search.trim().toLowerCase()));
  return <div className="settings-page"><div className="page-heading"><div><span className="eyebrow">EXTEND YOUR WORKSPACE</span>
    <h1>Plugins</h1><p>Find, install, and share packages of skills, agents, and tools for your account.</p></div>
    <label className="button secondary"><Upload size={15} />Import plugin<input className="visually-hidden" type="file"
      accept=".json,application/json" aria-label="Import plugin package" disabled={busy || !!preview || !!removing} onChange={(event) => {
        const file = event.target.files?.[0]; event.target.value = "";
        if (file) void perform(async () => {
          if (file.size > maxPluginBytes) throw new Error("Plugin packages must be no larger than 128 KiB.");
          setPreview(pluginManifestSchema.parse(JSON.parse(await file.text())));
        });
      }} /></label></div>
    {error && <p role="alert" className="form-error">{error}</p>}
    {!index && !error && <p role="status">Loading plugins...</p>}
    {index && <>
      <section className="settings-card"><h2>Installed plugins</h2>
        {!index.installed.length && <p>No plugins installed.</p>}
        {index.installed.some(({ manifest }) => manifest.skills.length || manifest.agents.length) && (connection ?
          <Field label="Model connection for plugin chats"><select value={connection.id} onChange={(event) => setProvider(event.target.value)}>
            {providers.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
          </select></Field> :
          <button type="button" className="button secondary" onClick={() => onConnections("models")}>Connect a model to start plugin chats</button>)}
        <div className="connection-grid">{index.installed.map(({ id, manifest }) => <article key={id} className="connection-card">
          <h3>{manifest.name}</h3><span className="muted small">{manifest.version}</span><p>{manifest.description}</p>
          <Capabilities manifest={manifest} />
          <div className="button-group">{(["skill", "agent"] as const).flatMap((kind) =>
            manifest[kind === "skill" ? "skills" : "agents"].map((item) => <button key={`${kind}:${item.id}`} type="button"
              className="button secondary small-button" disabled={busy || !connection} onClick={() => launch(id, kind, item.id)}>
              Start {kind}: {item.name}</button>))}
            {manifest.connections.length > 0 && <button type="button" className="button secondary small-button" onClick={() => onConnections("mcp")}>Manage connections</button>}
          </div>
          <div className="button-group"><a className="text-link" href={`/api/plugins/${id}/export`} download aria-label={`Share ${manifest.name} package`}><Download size={15} />Share package</a>
            <button type="button" className="button secondary small-button" disabled={busy} onClick={() => { setError(""); setRemoving({ id, manifest }); }}>Remove {manifest.name}</button>
          </div>
        </article>)}</div>
      </section>
      <section className="settings-card"><h2>Find plugins</h2>
        <Field label="Search plugin catalog"><input type="search" value={search} onChange={(event) => setSearch(event.target.value)} /></Field>
        {!found?.length && <p>No matching catalog plugins. You can also import a package.</p>}
        <div className="connection-grid">{found?.map((manifest) => <article key={manifest.id} className="connection-card">
          <Package size={20} /><h3>{manifest.name}</h3><p>{manifest.description}</p>
          <button type="button" className="button secondary" disabled={busy || index.installed.some((item) => item.manifest.id === manifest.id)}
            onClick={() => { setError(""); setPreview(manifest); }}>Review {manifest.name}</button>
        </article>)}</div>
      </section>
    </>}
    {preview && <Modal title={`Review ${preview.name}`} onClose={() => { if (!busy) { setPreview(undefined); setError(""); } }}>
      <p>{preview.description}</p><p>Version {preview.version}. Only install packages you trust. Tools require per-call approval.</p>
      <Capabilities manifest={preview} />
      {error && <p role="alert" className="form-error">{error}</p>}
      <button type="button" className="button primary" disabled={busy} onClick={() => void perform(async () => {
        await write("/api/plugins", "POST", idResponse, preview);
        setPreview(undefined); await updated();
      })}>Install plugin</button>
    </Modal>}
    {removing && <Modal title={`Remove ${removing.manifest.name}?`} onClose={() => { if (!busy) { setRemoving(undefined); setError(""); } }}>
      <p>Plugin connections and their saved headers will be removed. Conversations that used the plugin stay readable but cannot run again.</p>
      {error && <p role="alert" className="form-error">{error}</p>}
      <button type="button" className="button primary" disabled={busy} onClick={() => void perform(async () => {
        await write(`/api/plugins/${removing.id}`, "DELETE", noContent);
        setRemoving(undefined); await updated();
      })}>Remove plugin</button>
    </Modal>}
  </div>;
}
