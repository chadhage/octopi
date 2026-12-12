import { useEffect, useState } from "react";
import { z } from "zod";
import { Check, LoaderCircle, Search, ShieldCheck } from "lucide-react";
import { connectionCheckSchema, modelCatalogSchema } from "../shared/contracts.ts";
import type { ConnectionCheck, ProviderView } from "../shared/contracts.ts";
import { api, errorMessage, write } from "./api.ts";
import { Field } from "./components.tsx";

export function ConnectionProbe({ provider, onUpdated, onVerified, onVerificationInvalidated }: {
  provider: ProviderView;
  onUpdated: () => Promise<void>;
  onVerified?: (check: ConnectionCheck) => void;
  onVerificationInvalidated?: () => void;
}) {
  const [model, setModel] = useState(provider.defaultModel);
  const [models, setModels] = useState<{ id: string; label: string }[]>([]);
  const [check, setCheck] = useState<ConnectionCheck | null>(provider.verification ?? null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState<"catalog" | "test" | "status" | null>(null);
  const [error, setError] = useState("");
  const [catalogNotice, setCatalogNotice] = useState("");
  useEffect(() => {
    setModel(provider.defaultModel); setCheck(provider.verification ?? null); setConsent(false); setModels([]);
    setError(""); setCatalogNotice("");
  }, [provider.id, provider.revision]);
  function chooseModel(value: string) { setModel(value); setCheck(null); setConsent(false); setError(""); setCatalogNotice(""); onVerificationInvalidated?.(); }
  async function refreshVerification() {
    setBusy("status"); setError(""); setCatalogNotice(""); onVerificationInvalidated?.();
    try {
      const selectedModel = model.trim();
      const result = await api(`/api/providers/${provider.id}/verification?model=${encodeURIComponent(selectedModel)}`,
        z.object({ verification: connectionCheckSchema.nullable() }));
      setModel(selectedModel); setCheck(result.verification);
      if (result.verification?.status === "verified") onVerified?.(result.verification);
      if (!result.verification) setCatalogNotice("No saved verification matches this model and configuration.");
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(null); }
  }
  async function discover() {
    setBusy("catalog"); setError(""); setCatalogNotice("");
    try {
      const result = await api(`/api/providers/${provider.id}/models`, modelCatalogSchema);
      setModels(result.models);
      setCatalogNotice(result.models.length ? `${result.models.length} models reported. Catalog access alone does not verify inference.` :
        "The provider returned an empty catalog. Enter an exact model ID manually.");
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(null); }
  }
  async function test() {
    if (!consent || !model.trim()) { setError("Choose a model and explicitly authorize the test message."); return; }
    const selectedModel = model.trim();
    setModel(selectedModel);
    setCheck(null); onVerificationInvalidated?.();
    setBusy("test"); setError(""); setCatalogNotice("");
    try {
      const result = await write(`/api/providers/${provider.id}/test`, "POST", connectionCheckSchema, {
        model: selectedModel, allowBillableTest: true,
      });
      setCheck(result);
      onVerified?.(result);
    } catch (failure) {
      setCheck(null);
      setError(errorMessage(failure));
    } finally {
      try { await onUpdated(); }
      catch (failure) { setError((current) => `${current ? `${current} ` : ""}The check finished, but refreshing settings failed: ${errorMessage(failure)}`); }
      setBusy(null);
    }
  }
  return <div className="form-stack">
    <p className="muted small">A saved credential is not proof of a working model. Catalog discovery is optional; the test message verifies actual inference with tools disabled.</p>
    <Field label="Model to verify"><input value={model} maxLength={200} required disabled={!!busy} onChange={(event) => chooseModel(event.target.value)} /></Field>
    <button className="button secondary align-start" disabled={!!busy || !provider.hasKey} onClick={() => { void discover(); }}>
      {busy === "catalog" ? <LoaderCircle className="spin" size={15} /> : <Search size={15} />}Discover models
    </button>
    <button className="button secondary align-start" disabled={!!busy || !model.trim()} onClick={() => { void refreshVerification(); }}>
      {busy === "status" ? <LoaderCircle className="spin" size={15} /> : <ShieldCheck size={15} />}Refresh verification
    </button>
    {!!models.length && <Field label="Discovered models"><select disabled={!!busy} value={models.some((item) => item.id === model) ? model : ""} onChange={(event) => chooseModel(event.target.value)}>
      <option value="" disabled>Choose a model or enter an ID above</option>
      {models.map((item) => <option value={item.id} key={item.id}>{item.label} / {item.id}</option>)}
    </select></Field>}
    {catalogNotice && <p className="muted small" role="status">{catalogNotice}</p>}
    {!provider.hasKey && <p className="form-error">Save a credential on this connection before verifying it.</p>}
    <label className="tool-choice"><input type="checkbox" checked={consent} disabled={!!busy} onChange={(event) => setConsent(event.target.checked)} />
      <span><strong>I authorize one test message. Provider charges may apply.</strong><small>The test sends a short acknowledgment request to this model. It does not call your tools or create a conversation.</small></span>
    </label>
    <button className="button primary align-start" disabled={!!busy || !consent || !provider.hasKey || !model.trim()} onClick={() => { void test(); }}>
      {busy === "test" ? <LoaderCircle className="spin" size={15} /> : <ShieldCheck size={15} />}{busy === "test" ? "Verifying model..." : "Send test message"}
    </button>
    {check?.status === "verified" && check.model === model && <div className="notice" role="status"><Check size={16} /><span>Verified {check.model} at {new Date(check.checkedAt).toLocaleTimeString()}.</span></div>}
    {check?.status === "failed" && <p className="form-error" role="alert">{check.message} ({check.code})</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <p className="muted small">Verification applies to this exact saved configuration and model. Editing the connection invalidates its previous check. Refresh reads saved results without sending another model request.</p>
  </div>;
}
