import { useState } from "react";
import type { FormEvent } from "react";
import { z } from "zod";
import { LoaderCircle, ShieldCheck } from "lucide-react";
import type {
  AgentInput, AgentView, McpInput, McpView, ProviderInput, ProviderView, ToolView,
} from "../shared/contracts.ts";
import { Field, Modal } from "./components.tsx";
import { errorMessage } from "./api.ts";
import { agentTemplates } from "../shared/templates.ts";

type ProviderKind = ProviderInput["kind"];
const presets: Record<ProviderKind, { label: string; protocol: ProviderInput["protocol"]; baseUrl: string }> = {
  openai: { label: "OpenAI", protocol: "openai", baseUrl: "https://api.openai.com/v1" },
  copilot: { label: "GitHub Copilot", protocol: "copilot", baseUrl: "" },
  claude: { label: "Claude", protocol: "anthropic", baseUrl: "https://api.anthropic.com" },
  grok: { label: "Grok", protocol: "openai", baseUrl: "https://api.x.ai/v1" },
  muse: { label: "Muse", protocol: "openai", baseUrl: "" },
  byok: { label: "Custom / BYOK", protocol: "openai", baseUrl: "" },
};

function SaveButton({ saving }: { saving: boolean }) {
  return <button className="button primary" type="submit" disabled={saving}>
    {saving && <LoaderCircle className="spin" size={16} />}{saving ? "Saving..." : "Save changes"}
  </button>;
}

export function ProviderEditor({ initial, onSave, onClose, embedded = false }: {
  initial?: ProviderView;
  onSave: (input: ProviderInput, id?: string) => Promise<void>;
  onClose: () => void;
  embedded?: boolean;
}) {
  const [kind, setKind] = useState<ProviderKind>(initial?.kind ?? "openai");
  const [name, setName] = useState(initial?.name ?? "OpenAI");
  const [protocol, setProtocol] = useState<ProviderInput["protocol"]>(initial?.protocol ?? "openai");
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? presets.openai.baseUrl);
  const [model, setModel] = useState(initial?.defaultModel ?? "");
  const [key, setKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault(); setSaving(true); setError("");
    try {
      await onSave({
        name, kind, protocol, baseUrl, defaultModel: model,
        ...(clearKey ? { apiKey: null } : key ? { apiKey: key } : {}),
      }, initial?.id);
      if (!embedded) onClose();
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setSaving(false); }
  }
  const form = <form onSubmit={(event) => { void submit(event); }} className="form-stack">
      <Field label="Provider"><select value={kind} onChange={(event) => {
        const selected = z.enum(["openai", "copilot", "claude", "grok", "muse", "byok"]).parse(event.target.value);
        setKind(selected); setName(presets[selected].label); setProtocol(presets[selected].protocol);
        setBaseUrl(presets[selected].baseUrl); setModel(""); setKey("");
      }}>{Object.entries(presets).map(([id, preset]) => <option key={id} value={id}>{preset.label}</option>)}</select></Field>
      <Field label="Connection name"><input required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} /></Field>
      {(kind === "muse" || kind === "byok") && <Field label="API protocol" hint="For another native protocol, register an AgentBackend in the framework.">
        <select value={protocol} onChange={(event) => setProtocol(z.enum(["openai", "anthropic"]).parse(event.target.value))}>
          <option value="openai">OpenAI-compatible Chat Completions</option><option value="anthropic">Anthropic Messages</option>
        </select>
      </Field>}
      {protocol !== "copilot" && <Field label="API base URL" hint="Custom origins must be allowed by the server operator. For OpenAI-compatible APIs, include /v1 when required.">
        <input type="url" required placeholder="https://your-provider.example/v1" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} />
      </Field>}
      <Field label="Default model ID" hint="Use an exact model ID supported by your account. Agents can override it.">
        <input required maxLength={200} placeholder="Enter your provider's model ID" value={model} onChange={(event) => setModel(event.target.value)} />
      </Field>
      <Field label={protocol === "copilot" ? "GitHub token" : "API key"}
        hint={initial?.hasKey ? "A credential is saved. Leave blank to keep it. Re-enter or clear it when changing endpoint origins." :
          protocol === "copilot" ? "Your own Copilot-entitled GitHub token. The host's signed-in account is never used." : "Your API key is required to run this connection. Stored encrypted; never returned to the browser."}>
        <input type="password" autoComplete="new-password" spellCheck={false} value={key} disabled={clearKey} required={!initial?.hasKey && !clearKey}
          placeholder={initial?.hasKey ? "Saved credential (unchanged)" : "Your credential"} onChange={(event) => setKey(event.target.value)} />
      </Field>
      {initial?.hasKey && <label className="check-label"><input type="checkbox" checked={clearKey} onChange={(event) => setClearKey(event.target.checked)} />Remove saved credential</label>}
      <p className="security-note"><ShieldCheck size={16} />Credentials belong to your account, not to an agent package.</p>
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="form-actions"><button type="button" className="button secondary" onClick={onClose}>Cancel</button><SaveButton saving={saving} /></div>
    </form>;
  return embedded ? form : <Modal title={initial ? "Edit model connection" : "Connect a model"} onClose={onClose}>{form}</Modal>;
}

export function AgentEditor({ initial, providers, tools, onSave, onClose, embedded = false, fixedConnection = false }: {
  initial?: AgentView | AgentInput;
  providers: ProviderView[];
  tools: ToolView[];
  onSave: (input: AgentInput, id?: string) => Promise<void>;
  onClose: () => void;
  embedded?: boolean;
  fixedConnection?: boolean;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [instructions, setInstructions] = useState(initial?.instructions ?? "");
  const [providerId, setProviderId] = useState(initial?.providerId ?? providers[0]?.id ?? "");
  const [model, setModel] = useState(initial?.model ?? providers[0]?.defaultModel ?? "");
  const [maxSteps, setMaxSteps] = useState(initial?.maxSteps ?? 8);
  const [enabledTools, setEnabledTools] = useState(initial?.enabledTools ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const known = new Set(tools.map((tool) => tool.name));
  const available = [...tools, ...enabledTools.filter((id) => !known.has(id)).map((id) => ({
    name: id, displayName: "Previously enabled tool", description: `Discover its MCP server to resolve ${id}.`,
  }))];
  const existingId = initial && "id" in initial ? initial.id : undefined;
  async function submit(event: FormEvent) {
    event.preventDefault(); setSaving(true); setError("");
    try {
      await onSave({ name, description, instructions, providerId, model, maxSteps, enabledTools }, existingId);
      if (!embedded) onClose();
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setSaving(false); }
  }
  const form = <form className="form-stack" onSubmit={(event) => { void submit(event); }}>
      {!existingId && <Field label="Starter template" hint="Optional. Choosing a template replaces the name, description, and instructions. It does not enable any tools.">
        <select defaultValue="" onChange={(event) => {
          const template = agentTemplates.find((item) => item.id === event.target.value);
          if (template) { setName(template.name); setDescription(template.description); setInstructions(template.instructions); }
        }}><option value="">Custom agent / keep current draft</option>{agentTemplates.map((template) =>
          <option value={template.id} key={template.id}>{template.name}</option>)}</select>
      </Field>}
      <div className="form-grid">
        <Field label="Agent name"><input autoFocus required maxLength={80} placeholder="Research companion" value={name} onChange={(event) => setName(event.target.value)} /></Field>
        <Field label="Model connection"><select required value={providerId} disabled={fixedConnection} onChange={(event) => {
          setProviderId(event.target.value);
          setModel(providers.find((provider) => provider.id === event.target.value)?.defaultModel ?? "");
        }}><option value="" disabled>Select a connection</option>{providers.map((provider) =>
          <option key={provider.id} value={provider.id}>{provider.name}</option>)}</select></Field>
      </div>
      <Field label="Description"><input maxLength={500} placeholder="What this agent helps you do" value={description} onChange={(event) => setDescription(event.target.value)} /></Field>
      <Field label="Instructions" hint="Define the agent's purpose, behavior, and boundaries."><textarea required rows={7} maxLength={32_000}
        placeholder="You help users..." value={instructions} onChange={(event) => setInstructions(event.target.value)} /></Field>
      <div className="form-grid"><Field label="Model ID"><input required maxLength={200} value={model} readOnly={fixedConnection} onChange={(event) => setModel(event.target.value)} /></Field>
        <Field label="Maximum model steps"><input required type="number" min={1} max={32} value={maxSteps} onChange={(event) => setMaxSteps(event.target.valueAsNumber)} /></Field></div>
      <fieldset className="tool-fieldset"><legend>Enabled tools</legend><p className="muted small">Only selected tools are exposed. Every remote MCP call requires approval.</p>
        {available.length ? available.map((tool) => <label className="tool-choice" key={tool.name}>
          <input type="checkbox" checked={enabledTools.includes(tool.name)} onChange={(event) => {
            setEnabledTools((current) => event.target.checked ? [...current, tool.name] : current.filter((id) => id !== tool.name));
          }} /><span><strong>{tool.displayName}</strong><small>{tool.description}</small></span>
        </label>) : <p className="muted small">Connect an MCP server and discover its tools in Connections.</p>}
      </fieldset>
      <p className="muted small">Changes apply to new conversations. Existing conversations retain their agent configuration.</p>
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="form-actions"><button className="button secondary" type="button" onClick={onClose}>Cancel</button><SaveButton saving={saving} /></div>
    </form>;
  return embedded ? form : <Modal title={existingId ? "Edit agent" : "Create an agent"} onClose={onClose}>{form}</Modal>;
}

export function McpEditor({ initial, onSave, onClose }: {
  initial?: McpView; onSave: (input: McpInput, id?: string) => Promise<void>; onClose: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [url, setUrl] = useState(initial?.url ?? "");
  const [headers, setHeaders] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault(); setSaving(true); setError("");
    try {
      const parsed = headers.trim() ? z.record(z.string(), z.string()).parse(JSON.parse(headers)) : undefined;
      await onSave({ name, url, ...(parsed ? { headers: parsed } : {}) }, initial?.id);
      onClose();
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setSaving(false); }
  }
  return <Modal title={initial ? "Edit MCP server" : "Connect an MCP server"} onClose={onClose}>
    <form className="form-stack" onSubmit={(event) => { void submit(event); }}>
      <Field label="Server name"><input autoFocus required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} /></Field>
      <Field label="Streamable HTTP URL" hint="The exact endpoint, such as https://tools.example/mcp. Its origin must be allowed by the operator.">
        <input required type="url" placeholder="https://tools.example/mcp" value={url} readOnly={initial?.managedByPlugin}
          onChange={(event) => setUrl(event.target.value)} />
      </Field>
      <Field label="Authentication headers (JSON)" hint={initial?.headerNames.length ?
        `Saved: ${initial.headerNames.join(", ")}. Leave blank to keep; enter {} to clear. Values are never returned.` :
        'Optional JSON object, for example {"Authorization":"Bearer YOUR_TOKEN"}. Stored encrypted.'}>
        <textarea rows={4} spellCheck={false} autoComplete="off" placeholder="{}" value={headers} onChange={(event) => setHeaders(event.target.value)} />
      </Field>
      <p className="security-note"><ShieldCheck size={16} />Remote HTTP only. No shell commands or local stdio processes.</p>
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="form-actions"><button className="button secondary" type="button" onClick={onClose}>Cancel</button><SaveButton saving={saving} /></div>
    </form>
  </Modal>;
}
