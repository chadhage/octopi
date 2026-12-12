import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ConnectionProbe } from "../../src/client/ConnectionProbe.tsx";
import { FirstAgentWizard } from "../../src/client/FirstAgentWizard.tsx";
import { ApiFixture, agentId, conversationId, failure, provider, providerId, tool, verified } from "./fixtures.ts";

function click(name: string | RegExp) { fireEvent.click(screen.getByRole("button", { name })); }
function choose(label: RegExp, value: string) { fireEvent.change(screen.getByLabelText(label), { target: { value } }); }
const checkPath = `/api/providers/${providerId}/verification?model=fixture-model`;
const testPath = `/api/providers/${providerId}/test`;

it("model discovery never spends inference, and changing the model invalidates previous consent and verification", async () => {
  const router = new ApiFixture()
    .on("GET", `/api/providers/${providerId}/models`, { models: [{ id: "fixture-model", label: "Fixture" }, { id: "other-model", label: "Other" }] })
    .on("GET", checkPath, { verification: verified });
  const onVerified = vi.fn(), invalidated = vi.fn();
  const props = { provider, onUpdated: vi.fn(async () => {}), onVerified, onVerificationInvalidated: invalidated };
  const { rerender } = render(<ConnectionProbe {...props} />);
  expect(screen.getByRole("button", { name: "Send test message" })).toBeDisabled();
  click("Discover models");
  expect(await screen.findByText(/2 models reported/)).toBeInTheDocument();
  choose(/^Discovered models/, "other-model");
  expect(screen.queryByText(/^Verified fixture-model/)).not.toBeInTheDocument();
  expect(invalidated).toHaveBeenCalledOnce();
  choose(/^Model to verify/, " fixture-model ");
  click("Refresh verification");
  await waitFor(() => expect(onVerified).toHaveBeenCalledWith(verified));
  expect(screen.getByLabelText("Model to verify")).toHaveValue("fixture-model");
  expect(router.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  fireEvent.click(screen.getByRole("checkbox"));
  rerender(<ConnectionProbe {...props} provider={{ ...provider, revision: "revision-2", defaultModel: "changed-model", verification: null }} />);
  expect(screen.getByRole("checkbox")).not.toBeChecked();
  expect(screen.getByLabelText("Model to verify")).toHaveValue("changed-model");
});

it("connection checks require consent, send exactly one authorized request, and keep successful checks when refresh fails", async () => {
  const router = new ApiFixture().on("POST", testPath, verified);
  const onVerified = vi.fn(), updated = vi.fn(async () => { throw new Error("Settings offline"); });
  render(<ConnectionProbe provider={provider} onUpdated={updated} onVerified={onVerified} />);
  fireEvent.click(screen.getByRole("checkbox"));
  click("Send test message");
  await waitFor(() => expect(updated).toHaveBeenCalledOnce());
  expect(onVerified).toHaveBeenCalledWith(verified);
  expect(router.fetch).toHaveBeenCalledExactlyOnceWith(testPath, expect.objectContaining({
    method: "POST", body: JSON.stringify({ model: "fixture-model", allowBillableTest: true }),
  }));
  expect(await screen.findByRole("alert")).toHaveTextContent("check finished, but refreshing settings failed: Settings offline");
  expect(screen.getByText(/^Verified fixture-model/)).toBeInTheDocument();
});

it("catalog, saved-status, inference, and settings errors remain visible and retryable", async () => {
  const router = new ApiFixture()
    .on("GET", `/api/providers/${providerId}/models`, { models: [] })
    .on("GET", checkPath, { verification: null })
    .on("POST", testPath, failure(502, "Credential rejected", "PROVIDER_AUTH_FAILED"));
  render(<ConnectionProbe provider={{ ...provider, verification: null }} onUpdated={async () => { throw new Error("Refresh unavailable"); }} />);
  click("Discover models");
  expect(await screen.findByText(/empty catalog/)).toBeInTheDocument();
  router.on("GET", `/api/providers/${providerId}/models`, failure(501, "Catalog unsupported"));
  click("Discover models");
  expect(await screen.findByRole("alert")).toHaveTextContent("Catalog unsupported");
  click("Refresh verification");
  expect(await screen.findByText(/No saved verification matches/)).toBeInTheDocument();
  router.on("GET", checkPath, failure(503, "Saved status unavailable"));
  click("Refresh verification");
  expect(await screen.findByRole("alert")).toHaveTextContent("Saved status unavailable");
  fireEvent.click(screen.getByRole("checkbox")); click("Send test message");
  expect(await screen.findByRole("alert")).toHaveTextContent("Credential rejected (PROVIDER_AUTH_FAILED)");
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Refresh unavailable"));
});

it("a connection without a credential cannot run discovery or inference and shows a saved failed check", () => {
  render(<ConnectionProbe provider={{ ...provider, hasKey: false, verification: { ...verified, status: "failed", message: "Earlier check failed", code: "FAILED" } }} onUpdated={async () => {}} />);
  expect(screen.getByRole("button", { name: "Discover models" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Send test message" })).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("Earlier check failed (FAILED)");
});

function wizardProps() {
  return { tools: [tool], onUpdated: vi.fn(async () => {}), onComplete: vi.fn(), onClose: vi.fn() };
}
async function useSaved() {
  await waitFor(() => expect(screen.getByRole("button", { name: /Use connection/ })).toBeEnabled());
  click(/Use connection/);
}
async function defineAgent() {
  click("Define agent");
  choose(/^Starter template/, "writing");
  click("Save changes");
}

it("the guided flow reuses a saved verification, creates a tool-free template, and starts the first conversation", async () => {
  const router = new ApiFixture().on("GET", "/api/ready", { status: "ready", code: null })
    .on("GET", checkPath, { verification: verified }).on("POST", "/api/agents", { id: agentId })
    .on("POST", "/api/conversations", { id: conversationId });
  const props = wizardProps();
  render(<FirstAgentWizard {...props} providers={[provider]} />);
  await useSaved(); await defineAgent();
  expect(await screen.findByText("Your agent is ready.")).toBeInTheDocument();
  const save = router.fetch.mock.calls.find(([path]) => path === "/api/agents");
  expect(JSON.parse(String(save?.[1]?.body))).toMatchObject({ name: "Writing partner", enabledTools: [], providerId, model: verified.model });
  click("Start first conversation");
  await waitFor(() => expect(props.onComplete).toHaveBeenCalledWith(conversationId));
  expect(router.fetch.mock.calls.some(([path]) => String(path).endsWith("/test"))).toBe(false);
});

it("readiness failures can be retried before creating a new connection, and cancelling a fresh setup closes it", async () => {
  const router = new ApiFixture().on("GET", "/api/ready", Response.json({ status: "not-ready", code: "DATABASE_UNAVAILABLE" }, { status: 503 }));
  const props = wizardProps();
  const { rerender } = render(<FirstAgentWizard {...props} providers={[]} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("database is not ready");
  router.on("GET", "/api/ready", failure(404));
  click("Check readiness again");
  expect(await screen.findByRole("alert")).toHaveTextContent("Readiness is unavailable");
  router.on("GET", "/api/ready", { status: "ready", code: null });
  click("Check readiness again");
  expect(await screen.findByLabelText(/^Default model ID/)).toBeInTheDocument();
  click("Cancel");
  expect(props.onClose).toHaveBeenCalledOnce();
  router.on("POST", "/api/providers", { id: providerId });
  props.onUpdated.mockImplementation(async () => { rerender(<FirstAgentWizard {...props} providers={[{ ...provider, verification: null }]} />); });
  choose(/^Default model ID/, "fixture-model");
  choose(/^API key/, "fixture-key");
  click("Save changes");
  expect(await screen.findByText("Prove the selected model can answer.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Define agent" })).toBeDisabled();
  router.on("POST", testPath, verified);
  fireEvent.click(screen.getByRole("checkbox"));
  click("Send test message");
  await waitFor(() => expect(screen.getByRole("button", { name: "Define agent" })).toBeEnabled());
});

it("wizard connection edits, adding/cancelling, and revision invalidation never preserve a stale approval", async () => {
  const router = new ApiFixture().on("GET", "/api/ready", { status: "ready", code: null })
    .on("PUT", `/api/providers/${providerId}`, { id: providerId });
  const props = wizardProps();
  const { rerender } = render(<FirstAgentWizard {...props} providers={[provider]} />);
  await useSaved(); click("Back");
  click("Add connection"); click("Cancel");
  expect(props.onClose).not.toHaveBeenCalled();
  click("Edit connection"); click("Save changes");
  expect(await screen.findByText("Prove the selected model can answer.")).toBeInTheDocument();
  expect(router.fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true);
  click("Back"); await useSaved(); click("Define agent");
  rerender(<FirstAgentWizard {...props} providers={[{ ...provider, revision: "revision-2", verification: null }]} />);
  expect(screen.getByText("The connection changed. Verify it again before continuing.")).toBeInTheDocument();
  click("Back to verification");
  expect(screen.getByRole("button", { name: "Define agent" })).toBeDisabled();
});

it("the wizard refuses stale verification at save time and surfaces post-save refresh and conversation failures", async () => {
  const router = new ApiFixture().on("GET", "/api/ready", { status: "ready", code: null })
    .on("GET", checkPath, { verification: null }).on("POST", "/api/agents", { id: agentId })
    .on("POST", "/api/conversations", failure(503, "Conversation unavailable"));
  const props = wizardProps();
  render(<FirstAgentWizard {...props} providers={[provider]} />);
  await useSaved(); await defineAgent();
  expect(await screen.findByRole("alert")).toHaveTextContent("connection changed");
  expect(router.fetch.mock.calls.some(([path]) => path === "/api/agents")).toBe(false);
  router.on("GET", checkPath, { verification: verified });
  props.onUpdated.mockRejectedValueOnce(new Error("Settings refresh failed"));
  click("Save changes");
  expect(await screen.findByText("Your agent is ready.")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("Agent created, but settings could not be refreshed");
  click("Start first conversation");
  expect(await screen.findByRole("alert")).toHaveTextContent("Conversation unavailable");
  router.on("POST", "/api/conversations", { id: conversationId });
  click("Start first conversation");
  await waitFor(() => expect(props.onComplete).toHaveBeenCalledWith(conversationId));
});

it("a saved connection with a failed settings refresh reports the partial result rather than starting an agent", async () => {
  new ApiFixture().on("GET", "/api/ready", { status: "ready", code: null }).on("POST", "/api/providers", { id: providerId });
  const props = wizardProps(); props.onUpdated.mockRejectedValueOnce(new Error("Settings offline"));
  render(<FirstAgentWizard {...props} providers={[]} />);
  await screen.findByLabelText(/^Default model ID/);
  choose(/^Default model ID/, "fixture-model"); choose(/^API key/, "fixture-key"); click("Save changes");
  expect(await screen.findByRole("alert")).toHaveTextContent("Connection saved, but settings could not be refreshed: Settings offline");
  expect(props.onComplete).not.toHaveBeenCalled();
});
