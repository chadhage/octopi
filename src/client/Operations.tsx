import { useCallback, useEffect, useState } from "react";
import { Download, RefreshCw, ShieldCheck } from "lucide-react";
import { diagnosticsSchema } from "../shared/contracts.ts";
import type { z } from "zod";
import { api, downloadJson, errorMessage } from "./api.ts";

export function OperationsPanel() {
  const [report, setReport] = useState<z.infer<typeof diagnosticsSchema> | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    setBusy(true); setError("");
    try { setReport(await api("/api/diagnostics", diagnosticsSchema)); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  return <section className="settings-card operations-card">
    <div className="section-heading"><div><h2>Server readiness & diagnostics</h2><p className="muted small">Owner-scoped counts and operational metadata, without connection credentials or conversation contents.</p></div><ShieldCheck size={22} /></div>
    {error && <p className="form-error" role="alert">{error}</p>}
    {report && <>
      <div className={report.readiness.status === "ready" ? "notice" : "form-error"} role="status">
        Database {report.readiness.status === "ready" ? "ready" : "not ready"} / schema {report.schemaVersion} / Octopi {report.version} / Node {report.nodeVersion}
      </div>
      <p className="muted small">{report.counts.providers} connections, {report.counts.agents} agents, {report.counts.activeRuns} active runs in your account.</p>
    </>}
    <div className="button-group operations-actions">
      <button className="button secondary" disabled={busy} onClick={() => { void refresh(); }}><RefreshCw size={15} />Refresh health</button>
      <button className="button secondary" disabled={busy || !report} onClick={() => {
        if (report) downloadJson(report, "octopi-diagnostics.json");
      }}><Download size={15} />Download diagnostics</button>
    </div>
    <p className="security-note"><ShieldCheck size={16} />The report excludes keys, headers, tokens, file paths, prompts, and tool outputs. Database backups are private and separate; use the operator backup command.</p>
  </section>;
}
