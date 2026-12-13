import { useCallback, useEffect, useState } from "react";
import { z } from "zod";
import { ArrowRight, Check, LoaderCircle, Plus, ShieldCheck } from "lucide-react";
import type { ConnectionCheck, ProviderView, ToolView } from "../shared/contracts.ts";
import { connectionCheckSchema } from "../shared/contracts.ts";
import { api, errorMessage, fetchReadiness, idResponse, write } from "./api.ts";
import { ConnectionProbe } from "./ConnectionProbe.tsx";
import { AgentEditor, ProviderEditor } from "./editors.tsx";
import { Field, Modal } from "./components.tsx";

export function FirstAgentWizard({ providers, tools, onUpdated, onComplete, onClose }: {
  providers: ProviderView[];
  tools: ToolView[];
  onUpdated: () => Promise<void>;
  onComplete: (conversationId: string) => void;
  onClose: () => void;
}) {
  const [step, setStep] = useState(0);
  const [providerId, setProviderId] = useState(providers[0]?.id ?? "");
  const [adding, setAdding] = useState(!providers.length);
  const [editing, setEditing] = useState(false);
  const [ready, setReady] = useState<boolean | null>(null);
  const [verified, setVerified] = useState<{ check: ConnectionCheck; revision: string | undefined } | null>(null);
  const [createdAgentId, setCreatedAgentId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const provider = providers.find((item) => item.id === providerId);
  const check = verified?.revision === provider?.revision ? verified?.check : null;
  const checkServer = useCallback(async () => {
    setReady(null); setError("");
    try {
      const result = await fetchReadiness();
      setReady(result.status === "ready");
      if (result.status !== "ready") setError("The database is not ready. Ask the operator to check server logs before continuing.");
    } catch (failure) { setReady(false); setError(errorMessage(failure)); }
  }, []);
  useEffect(() => { void checkServer(); }, [checkServer]);
  function useConnection() {
    if (!provider) { setError("Choose a saved connection."); return; }
    setVerified(provider.verification?.status === "verified" ? { check: provider.verification, revision: provider.revision } : null);
    setError(""); setStep(1);
  }
  async function startConversation() {
    if (!createdAgentId) { setError("Create the agent before starting a conversation."); return; }
    setBusy(true); setError("");
    try {
      const { id } = await write("/api/conversations", "POST", idResponse, { agentId: createdAgentId, destination: { scope: "private" } });
      onComplete(id);
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }
  return <Modal title="Create your first successful agent" onClose={onClose}>
    <ol className="wizard-steps" aria-label="Setup progress">{["Connect", "Verify", "Define", "Chat"].map((label, index) =>
      <li key={label} aria-current={(createdAgentId ? 3 : step) === index ? "step" : undefined}>
        <span>{index < (createdAgentId ? 3 : step) ? <Check size={12} /> : index + 1}</span>{label}
      </li>)}</ol>
    <p className="security-note"><ShieldCheck size={16} />{ready === null ? "Checking server readiness..." : ready ? "Database and schema are ready. You are signed in." : "Server readiness needs attention."}</p>
    {ready === false && <button className="button secondary" onClick={() => { void checkServer(); }}>Check readiness again</button>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {createdAgentId ? <div className="wizard-success">
      <span className="empty-icon"><Check size={26} /></span><h3>Your agent is ready.</h3>
      <p className="muted">The connection was verified, your instructions are saved, and tools remain under your control.</p>
      <button className="button primary" disabled={busy} onClick={() => { void startConversation(); }}>
        {busy ? <LoaderCircle className="spin" size={16} /> : <ArrowRight size={16} />}Start first conversation
      </button>
    </div> : <>
      {step === 0 && <div className="form-stack wizard-body">
        <h3>Choose the intelligence behind your agent.</h3>
        {!adding && <>
          <Field label="Saved connection"><select value={providerId} onChange={(event) => { setProviderId(event.target.value); setVerified(null); }}>
            <option value="" disabled>Choose a connection</option>{providers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></Field>
          <div className="button-group wizard-connection-actions"><button className="button secondary" onClick={() => { setEditing(false); setAdding(true); }}><Plus size={15} />Add connection</button>
            <button className="button secondary" disabled={!provider} onClick={() => { setEditing(true); setAdding(true); }}>Edit connection</button>
            <button className="button primary" disabled={ready !== true || !provider} onClick={useConnection}>Use connection <ArrowRight size={15} /></button></div>
        </>}
        {adding && ready === true && <ProviderEditor embedded {...(editing && provider ? { initial: provider } : {})}
          onClose={() => providers.length ? setAdding(false) : onClose()} onSave={async (input, id) => {
          const result = await write(id ? `/api/providers/${id}` : "/api/providers", id ? "PUT" : "POST", idResponse, input);
          setProviderId(result.id); setAdding(false); setVerified(null);
          try { await onUpdated(); setStep(1); }
          catch (failure) { setError(`Connection saved, but settings could not be refreshed: ${errorMessage(failure)}`); }
        }} />}
      </div>}
      {step === 1 && provider && <div className="wizard-body">
        <h3>Prove the selected model can answer.</h3>
        <ConnectionProbe key={provider.id} provider={provider} onUpdated={onUpdated}
          onVerified={(value) => setVerified({ check: value, revision: provider.revision })} onVerificationInvalidated={() => setVerified(null)} />
        <div className="form-actions"><button className="button secondary" onClick={() => { setStep(0); setError(""); }}>Back</button>
          <button className="button primary" disabled={check?.status !== "verified"} onClick={() => { setStep(2); setError(""); }}>Define agent <ArrowRight size={15} /></button></div>
      </div>}
      {step === 1 && !provider && <p className="muted wizard-body" role="status">Loading the saved connection...</p>}
      {step === 2 && provider && check?.status === "verified" && <div className="wizard-body">
        <h3>Give the agent a purpose.</h3>
        <p className="muted small">Pick a template or write your own instructions. No template enables tools or includes credentials.</p>
        <AgentEditor embedded fixedConnection providers={providers} tools={tools} initial={{
          name: "", description: "", instructions: "", providerId: provider.id, model: check.model, maxSteps: 8, enabledTools: [],
        }} onClose={() => setStep(1)} onSave={async (input) => {
          const current = await api(`/api/providers/${provider.id}/verification?model=${encodeURIComponent(input.model)}`,
            z.object({ verification: connectionCheckSchema.nullable() }));
          if (current.verification?.status !== "verified") throw new Error("The connection changed. Go back and verify the model again.");
          const { id } = await write("/api/agents", "POST", idResponse, input);
          setCreatedAgentId(id);
          try { await onUpdated(); }
          catch (failure) { setError(`Agent created, but settings could not be refreshed: ${errorMessage(failure)}`); }
        }} />
      </div>}
      {step === 2 && check?.status !== "verified" && <div className="wizard-body"><p className="form-error">The connection changed. Verify it again before continuing.</p>
        <button className="button secondary" onClick={() => setStep(1)}>Back to verification</button></div>}
    </>}
  </Modal>;
}
