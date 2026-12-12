import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { LoaderCircle, RefreshCw } from "lucide-react";
import { runSummarySchema, runTraceSchema } from "../shared/contracts.ts";
import type { RunSummary, RunTrace } from "../shared/contracts.ts";
import { api, errorMessage } from "./api.ts";
import { Field, Modal } from "./components.tsx";

function elapsed(start: number | null, end: number | null) {
  if (start === null || end === null) return "Not recorded";
  if (end < start) return "Clock changed";
  return `${((end - start) / 1_000).toFixed(2)} s`;
}

export function RunInspector({ conversationId, onClose }: { conversationId: string; onClose: () => void }) {
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [selected, setSelected] = useState("");
  const [trace, setTrace] = useState<RunTrace | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const currentRun = useRef(selected);
  currentRun.current = selected;
  const loadRuns = useCallback(async () => {
    const result = await api(`/api/conversations/${conversationId}/runs`, z.object({ runs: z.array(runSummarySchema) }));
    setRuns(result.runs); setSelected((current) => current || result.runs[0]?.id || "");
  }, [conversationId]);
  const loadTrace = useCallback(async () => {
    if (!selected) return;
    setBusy(true); setError("");
    try {
      const result = await api(`/api/runs/${selected}/trace`, runTraceSchema);
      if (currentRun.current === selected) setTrace(result);
    }
    catch (failure) { if (currentRun.current === selected) setError(errorMessage(failure)); }
    finally { if (currentRun.current === selected) setBusy(false); }
  }, [selected]);
  useEffect(() => { loadRuns().catch((failure: unknown) => setError(errorMessage(failure))); }, [loadRuns]);
  useEffect(() => { setTrace(null); void loadTrace(); }, [loadTrace]);
  async function more() {
    if (!trace || trace.nextCursor === null) return;
    setBusy(true); setError("");
    try {
      const result = await api(`/api/runs/${selected}/trace?after=${trace.nextCursor}`, runTraceSchema);
      if (currentRun.current === selected) setTrace({ ...result, events: [...trace.events, ...result.events] });
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }
  return <Modal title="Run history" onClose={onClose}>
    <div className="run-inspector form-stack">
      <p className="muted small">The most recent 50 runs. Timelines persist across reloads. Text deltas are omitted here; full replies stay in the conversation.</p>
      <Field label="Run"><select value={selected} disabled={busy} onChange={(event) => setSelected(event.target.value)}>
        {!runs.length && <option value="">No runs yet</option>}{runs.map((run) => <option value={run.id} key={run.id}>
          {run.startedAt === null ? "Legacy run" : new Date(run.startedAt).toLocaleString()} / {run.status} / {run.model}
        </option>)}
      </select></Field>
      <button className="button secondary align-start" disabled={busy || !selected} onClick={() => {
        Promise.all([loadRuns(), loadTrace()]).catch((failure: unknown) => setError(errorMessage(failure)));
      }}><RefreshCw size={14} />Refresh run</button>
      {error && <p className="form-error" role="alert">{error}</p>}
      {busy && !trace && <p className="muted"><LoaderCircle size={16} className="spin" />Loading run...</p>}
      {trace && <>
        <div className="run-metrics">
          <div><span>Status</span><strong>{trace.run.status}</strong></div>
          <div><span>Duration</span><strong>{elapsed(trace.run.startedAt, trace.run.finishedAt)}</strong></div>
          <div><span>Time to first text</span><strong>{elapsed(trace.run.startedAt, trace.run.firstTokenAt)}</strong></div>
          <div><span>Model</span><strong>{trace.run.model}</strong></div>
          <div><span>Reported input tokens</span><strong>{trace.run.inputTokens?.toLocaleString() ?? "Not reported"}</strong></div>
          <div><span>Reported output tokens</span><strong>{trace.run.outputTokens?.toLocaleString() ?? "Not reported"}</strong></div>
        </div>
        <p className="muted small">{trace.run.usageReports} usage reports. Counts may be incomplete if a provider does not report every request. No billing cost is inferred. Legacy timestamps are not invented.</p>
        {trace.run.error && <p className="form-error" role="alert">{trace.run.errorCode && <strong>{trace.run.errorCode}: </strong>}{trace.run.error}</p>}
        <div className="trace-events">{trace.events.map((item) => <details className="trace-event" key={item.seq}>
          <summary><strong>{item.event.type.replaceAll("-", " ")}</strong><time>{item.createdAt === null ? "Time not recorded" : new Date(item.createdAt).toLocaleTimeString()}</time></summary>
          {item.event.type === "approval-resolved" && <p className="muted small">{item.event.approved ? "Approved" : "Denied"} by {item.event.actor ?? "an automatic decision"}.</p>}
          <pre>{JSON.stringify(item.event, null, 2)}</pre>
        </details>)}</div>
        {trace.nextCursor !== null && <button className="button secondary" disabled={busy} onClick={() => { void more(); }}>Load more events</button>}
      </>}
    </div>
  </Modal>;
}
