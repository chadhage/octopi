import { useCallback, useEffect, useState } from "react";
import { z } from "zod";
import { Check, LogOut, MonitorSmartphone, ShieldCheck } from "lucide-react";
import type { AgentView, Preferences, UserView } from "../shared/contracts.ts";
import { preferencesSchema } from "../shared/contracts.ts";
import { api, errorMessage, noContent, write } from "./api.ts";
import { Field } from "./components.tsx";
import { OperationsPanel } from "./Operations.tsx";
import { DestinationSelect, destinationFromKey, destinationKey } from "./Collaboration.tsx";
import type { CollaborationOptions, Workspace } from "./Collaboration.tsx";

const sessionSchema = z.object({
  id: z.string(), label: z.string(), createdAt: z.number(), expiresAt: z.number(), current: z.boolean(),
});
type DeviceSession = z.infer<typeof sessionSchema>;

export function AccountPanel({ user, preferences, agents, onPreferences, onSignOut, collaboration, workspaces = [], authMode = "standalone" }: {
  user: UserView; preferences: Preferences; agents: AgentView[];
  onPreferences: (preferences: Preferences) => void; onSignOut: () => void;
  collaboration?: CollaborationOptions | undefined; workspaces?: Workspace[]; authMode?: "standalone" | "entra";
}) {
  const [theme, setTheme] = useState(preferences.theme);
  const [defaultAgentId, setDefaultAgentId] = useState(preferences.defaultAgentId ?? "");
  const [destination, setDestination] = useState(destinationKey(preferences.conversationDestination));
  const [sessions, setSessions] = useState<DeviceSession[]>([]);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const loadSessions = useCallback(async () => {
    const result = await api("/api/account/sessions", z.object({ sessions: z.array(sessionSchema) }));
    setSessions(result.sessions);
  }, []);
  useEffect(() => { loadSessions().catch((failure: unknown) => setError(errorMessage(failure))); }, [loadSessions]);
  async function perform(action: () => Promise<void>) {
    setBusy(true); setError(""); setNotice("");
    try { await action(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }
  return <div className="settings-page"><div className="page-heading"><div><span className="eyebrow">MAKE IT YOURS</span>
    <h1>Account & preferences</h1><p>Your workspace follows you, not your device.</p></div></div>
    {error && <div className="inline-error" role="alert">{error}</div>}
    {notice && <div className="notice" role="status"><Check size={16} />{notice}</div>}
    <div className="settings-grid"><section className="settings-card"><h2>Personal preferences</h2><p className="muted small">Saved on the server for {user.username}.</p>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault();
        void perform(async () => {
          const result = await write("/api/preferences", "PUT", preferencesSchema, {
            theme, defaultAgentId: defaultAgentId || null, conversationDestination: destinationFromKey(destination),
          });
          onPreferences(result); setNotice("Preferences saved to your account.");
        });
      }}>
        <Field label="Appearance"><select value={theme} onChange={(event) => setTheme(z.enum(["dark", "light", "system"]).parse(event.target.value))}>
          <option value="dark">Dark</option><option value="light">Light</option><option value="system">Match device</option>
        </select></Field>
        <Field label="Default agent"><select value={defaultAgentId} onChange={(event) => setDefaultAgentId(event.target.value)}>
          <option value="">No preference</option>{agents.map((agent) => <option value={agent.id} key={agent.id}>{agent.name}</option>)}
        </select></Field>
        {collaboration && (collaboration.shared || collaboration.workspaces || destination) &&
          <Field label="Default conversation destination"><DestinationSelect label="Default conversation destination" value={destination}
            options={collaboration} workspaces={workspaces} onChange={setDestination} inherit /></Field>}
        <button className="button primary align-start" disabled={busy}>Save preferences</button>
      </form>
    </section>
    {authMode === "entra" ? <section className="settings-card"><h2>Microsoft Entra sign-in</h2>
      {user.profile?.email && <p>Organization email: {user.profile.email}</p>}
      <p className="muted small">Your organization manages your password and collaboration roles.</p></section> :
    <section className="settings-card"><h2>Password & security</h2><p className="muted small">Changing your password signs out all other devices.</p>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault();
        void perform(async () => {
          if (newPassword !== confirmation) throw new Error("New passwords do not match.");
          await write("/api/account/password", "POST", noContent, { currentPassword, newPassword });
          setCurrentPassword(""); setNewPassword(""); setConfirmation("");
          await loadSessions(); setNotice("Password updated. Other devices have been signed out.");
        });
      }}>
        <Field label="Current password"><input type="password" autoComplete="current-password" required value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} /></Field>
        <Field label="New password"><input type="password" autoComplete="new-password" minLength={12} maxLength={1_024} required value={newPassword} onChange={(event) => setNewPassword(event.target.value)} /></Field>
        <Field label="Confirm new password"><input type="password" autoComplete="new-password" required value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /></Field>
        <button className="button secondary align-start" disabled={busy}>Update password</button>
      </form>
    </section>}</div>
    <section className="settings-card device-card"><div className="section-heading"><div><h2>Signed-in devices</h2><p className="muted small">
      {authMode === "entra" ? "Sessions expire when the Entra ID token expires." : "Sessions expire after seven days."} Revoke a device at any time.</p></div><MonitorSmartphone size={22} /></div>
      {sessions.map((session) => <div className="device-row" key={session.id}><span className="connection-icon"><MonitorSmartphone size={20} /></span>
        <div><strong>{session.current ? "This device" : "Another device"}</strong><p title={session.label}>{session.label}</p><small>Signed in {new Date(session.createdAt).toLocaleString()}</small></div>
        {session.current ? <span className="tag accent">Current</span> : <button className="button secondary small-button" disabled={busy} onClick={() => {
          void perform(async () => { await write(`/api/account/sessions/${session.id}`, "DELETE", noContent); await loadSessions(); });
        }}>Revoke</button>}
      </div>)}
      <div className="security-note"><ShieldCheck size={16} />Session cookies are HTTP-only. Model keys and MCP credentials are encrypted at rest.</div>
    </section>
    <OperationsPanel />
    <button className="button secondary" onClick={onSignOut}><LogOut size={16} />Sign out of this device</button>
  </div>;
}
