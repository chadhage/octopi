import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AccountPanel } from "../../src/client/Account.tsx";
import { OperationsPanel } from "../../src/client/Operations.tsx";
import { RunInspector } from "../../src/client/RunInspector.tsx";
import { ApiFixture, agent, diagnostics, failure, runSummary } from "./fixtures.ts";

function click(name: string | RegExp) { fireEvent.click(screen.getByRole("button", { name })); }
function change(label: string, value: string) { fireEvent.change(screen.getByLabelText(label), { target: { value } }); }

it("account preferences, password mismatch/retry, device revocation, and sign-out preserve explicit user control", async () => {
  let sessions = [
    { id: "session-current", label: "Fixture browser", createdAt: 1, expiresAt: 2, current: true },
    { id: "session-other", label: "Another browser", createdAt: 1, expiresAt: 2, current: false },
  ];
  const router = new ApiFixture().workspace()
    .handle("GET", "/api/account/sessions", () => ({ sessions }))
    .handle("DELETE", "/api/account/sessions/session-other", () => { sessions = sessions.filter((item) => item.current); })
    .on("PUT", "/api/preferences", { theme: "system", defaultAgentId: agent.id })
    .on("POST", "/api/account/password", undefined);
  const onPreferences = vi.fn(), onSignOut = vi.fn();
  render(<AccountPanel user={{ id: "user-1", username: "fixture-user" }} preferences={{ theme: "dark", defaultAgentId: null }} agents={[agent]} onPreferences={onPreferences} onSignOut={onSignOut} />);
  expect(await screen.findByText("Another device")).toBeInTheDocument();
  change("Appearance", "system"); change("Default agent", agent.id); click("Save preferences");
  await waitFor(() => expect(onPreferences).toHaveBeenCalledWith({ theme: "system", defaultAgentId: agent.id }));
  router.on("PUT", "/api/preferences", { theme: "light", defaultAgentId: null });
  change("Appearance", "light"); change("Default agent", ""); click("Save preferences");
  await waitFor(() => expect(onPreferences).toHaveBeenCalledWith({ theme: "light", defaultAgentId: null }));
  click("Revoke");
  await waitFor(() => expect(screen.queryByText("Another device")).not.toBeInTheDocument());
  change("Current password", "fixture-old-password"); change("New password", "fixture-new-password"); change("Confirm new password", "not-matching-password");
  click("Update password");
  expect(await screen.findByRole("alert")).toHaveTextContent("New passwords do not match");
  change("Confirm new password", "fixture-new-password");
  router.on("POST", "/api/account/password", failure(403, "Current password rejected"));
  click("Update password");
  expect(await screen.findByRole("alert")).toHaveTextContent("Current password rejected");
  router.on("POST", "/api/account/password", undefined); click("Update password");
  expect(await screen.findByText("Password updated. Other devices have been signed out.")).toBeInTheDocument();
  expect(screen.getByLabelText("Current password")).toHaveValue("");
  expect(screen.getByLabelText("New password")).toHaveValue("");
  click("Sign out of this device"); expect(onSignOut).toHaveBeenCalledOnce();
});

it("session-list failures are visible while diagnostics can be refreshed and downloaded without private data", async () => {
  const router = new ApiFixture().on("GET", "/api/account/sessions", failure(503, "Sessions unavailable"))
    .on("GET", "/api/diagnostics", failure(503, "Diagnostics unavailable"));
  const { unmount } = render(<AccountPanel user={{ id: "u", username: "fixture" }} preferences={{ theme: "dark", defaultAgentId: agent.id }} agents={[]} onPreferences={() => {}} onSignOut={() => {}} />);
  await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
  unmount();
  router.on("GET", "/api/diagnostics", { ...diagnostics, readiness: { status: "not-ready", code: "DATABASE_UNAVAILABLE" } });
  const make = vi.fn(() => "blob:diagnostics"), revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL { static createObjectURL = make; static revokeObjectURL = revoke; });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  render(<OperationsPanel />);
  expect(await screen.findByRole("status")).toHaveTextContent("Database not ready");
  router.on("GET", "/api/diagnostics", diagnostics); click("Refresh health");
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Database ready"));
  vi.useFakeTimers();
  click("Download diagnostics"); expect(make).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1_000);
  expect(revoke).toHaveBeenCalledWith("blob:diagnostics");
  vi.useRealTimers();
  router.on("GET", "/api/diagnostics", failure(500, "Refresh failed")); click("Refresh health");
  expect(await screen.findByRole("alert")).toHaveTextContent("Refresh failed");
});

it("the persistent run inspector paginates actual event details and distinguishes recorded, legacy, and reversed clocks", async () => {
  const legacy = { ...runSummary, id: "legacy", status: "failed" as const, startedAt: null, finishedAt: null, firstTokenAt: null, inputTokens: null, outputTokens: null, error: "Legacy failure", errorCode: "PROVIDER_TIMEOUT" };
  const clock = { ...runSummary, id: "clock", finishedAt: runSummary.startedAt! - 1, firstTokenAt: runSummary.startedAt! - 1, error: "Clock warning", errorCode: null };
  const first = {
    run: runSummary, nextCursor: 1,
    events: [{ seq: 1, createdAt: 1, event: { type: "approval-resolved", approvalId: "a1", approved: true, actor: "Fixture user" } }],
  };
  const router = new ApiFixture().on("GET", "/api/conversations/c1/runs", { runs: [runSummary, legacy, clock] })
    .on("GET", "/api/runs/run-1/trace", first)
    .on("GET", "/api/runs/run-1/trace?after=1", { run: runSummary, nextCursor: null, events: [{ seq: 2, createdAt: null, event: { type: "approval-resolved", approvalId: "a2", approved: false } }] })
    .on("GET", "/api/runs/legacy/trace", { run: legacy, nextCursor: null, events: [] })
    .on("GET", "/api/runs/clock/trace", { run: clock, nextCursor: null, events: [] });
  const onClose = vi.fn();
  render(<RunInspector conversationId="c1" onClose={onClose} />);
  expect(await screen.findByText("2.00 s")).toBeInTheDocument();
  expect(screen.getByText("0.50 s")).toBeInTheDocument();
  expect(screen.getByText("Approved by Fixture user.")).toBeInTheDocument();
  click("Load more events");
  expect(await screen.findByText("Denied by an automatic decision.")).toBeInTheDocument();
  expect(screen.getByText("Time not recorded")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
  click("Refresh run");
  expect(await screen.findByRole("button", { name: "Load more events" })).toBeEnabled();
  change("Run", "legacy");
  expect(await screen.findByRole("alert")).toHaveTextContent("PROVIDER_TIMEOUT: Legacy failure");
  expect(screen.getAllByText("Not recorded")).toHaveLength(2);
  expect(screen.getAllByText("Not reported")).toHaveLength(2);
  change("Run", "clock");
  expect(await screen.findByRole("alert")).toHaveTextContent("Clock warning");
  expect(screen.getAllByText("Clock changed")).toHaveLength(2);
  router.on("GET", "/api/runs/clock/trace", failure(500, "Trace unavailable")); click("Refresh run");
  expect(await screen.findByText("Trace unavailable")).toBeInTheDocument();
  click("Close dialog"); expect(onClose).toHaveBeenCalledOnce();
});

it("run list and pagination failures do not masquerade as an empty successful trace", async () => {
  const router = new ApiFixture().on("GET", "/api/conversations/empty/runs", { runs: [] });
  const { rerender } = render(<RunInspector conversationId="empty" onClose={() => {}} />);
  await screen.findByRole("option", { name: "No runs yet" });
  expect(screen.getByRole("button", { name: "Refresh run" })).toBeDisabled();
  router.on("GET", "/api/conversations/broken/runs", failure(500, "Run list unavailable"));
  rerender(<RunInspector key="broken" conversationId="broken" onClose={() => {}} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Run list unavailable");
  router.on("GET", "/api/conversations/c1/runs", { runs: [runSummary] })
    .on("GET", "/api/runs/run-1/trace", { run: runSummary, events: [], nextCursor: 5 })
    .on("GET", "/api/runs/run-1/trace?after=5", failure(500, "Page unavailable"));
  rerender(<RunInspector key="pages" conversationId="c1" onClose={() => {}} />);
  await screen.findByText("2.00 s"); click("Load more events");
  expect(await screen.findByRole("alert")).toHaveTextContent("Page unavailable");
});
