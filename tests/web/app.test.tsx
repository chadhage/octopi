import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { App } from "../../src/client/App.tsx";
import { agentSchema, mcpSchema, providerSchema } from "../../src/shared/contracts.ts";
import type { AgentView, ConversationView, McpView, ProviderView } from "../../src/shared/contracts.ts";
import { ApiFixture, agent, conversation, conversationId, failure, provider, providerId, tool, verified } from "./fixtures.ts";

const addedAgentId = "44444444-4444-4444-8444-444444444444";
const addedProviderId = "55555555-5555-4555-8555-555555555555";
const mcpId = "77777777-7777-4777-8777-777777777777";
interface Resources { providers: ProviderView[]; agents: AgentView[]; servers: McpView[]; conversations: ConversationView[] }
function workspace(initial: Partial<Resources> = {}) {
  const state: Resources = { providers: [provider], agents: [agent], servers: [], conversations: [conversation], ...initial };
  const router = new ApiFixture().workspace()
    .handle("GET", "/api/providers", () => ({ providers: state.providers }))
    .handle("GET", "/api/agents", () => ({ agents: state.agents }))
    .handle("GET", "/api/mcp", () => ({ servers: state.servers }))
    .handle("GET", "/api/conversations", () => ({ conversations: state.conversations }));
  let serial = 0;
  router.handle("POST", "/api/conversations", (init) => {
    const body = z.object({ agentId: z.string() }).parse(JSON.parse(String(init?.body)));
    const selected = state.agents.find((item) => item.id === body.agentId);
    if (!selected) throw new Error("The requested fixture agent does not exist");
    const id = `66666666-6666-4666-8666-${String(++serial).padStart(12, "0")}`;
    const created = { ...conversation, id, agentId: selected.id, agentName: selected.name, title: `New conversation ${serial}` };
    state.conversations.push(created);
    router.on("GET", `/api/conversations/${id}`, { conversation: created, agent: selected, messages: [], activeRun: null })
      .handle("DELETE", `/api/conversations/${id}`, () => { state.conversations = state.conversations.filter((item) => item.id !== id); });
    return { id };
  });
  router.handle("POST", "/api/agents", (init) => {
    state.agents.push({ ...agentSchema.parse(JSON.parse(String(init?.body))), id: addedAgentId });
    return { id: addedAgentId };
  }).handle("PUT", `/api/agents/${agent.id}`, (init) => {
    state.agents = state.agents.map((item) => item.id === agent.id ? { ...agentSchema.parse(JSON.parse(String(init?.body))), id: agent.id } : item);
    return { id: agent.id };
  });
  for (const id of [agent.id, addedAgentId]) router.handle("DELETE", `/api/agents/${id}`, () => { state.agents = state.agents.filter((item) => item.id !== id); });
  for (const [method, id] of [["POST", addedProviderId], ["PUT", providerId]] as const) {
    router.handle(method, method === "POST" ? "/api/providers" : `/api/providers/${id}`, (init) => {
      const { apiKey, ...input } = providerSchema.parse(JSON.parse(String(init?.body)));
      const previous = state.providers.find((item) => item.id === id);
      const value = { ...input, id, hasKey: apiKey === undefined ? previous?.hasKey ?? false : !!apiKey, revision: "edited-revision", verification: null };
      state.providers = [...state.providers.filter((item) => item.id !== id), value];
      return { id };
    });
    router.handle("DELETE", `/api/providers/${id}`, () => { state.providers = state.providers.filter((item) => item.id !== id); });
  }
  for (const method of ["POST", "PUT"] as const) {
    router.handle(method, method === "POST" ? "/api/mcp" : `/api/mcp/${mcpId}`, (init) => {
      const { headers, ...input } = mcpSchema.parse(JSON.parse(String(init?.body)));
      const previous = state.servers.find((item) => item.id === mcpId);
      state.servers = [{ ...input, id: mcpId, headerNames: headers ? Object.keys(headers) : previous?.headerNames ?? [] }];
      return { id: mcpId };
    });
  }
  router.handle("DELETE", `/api/mcp/${mcpId}`, () => { state.servers = []; })
    .handle("DELETE", `/api/conversations/${conversationId}`, () => { state.conversations = state.conversations.filter((item) => item.id !== conversationId); });
  return { router, state };
}
function click(name: string | RegExp) { fireEvent.click(screen.getByRole("button", { name })); }
function change(label: string | RegExp, value: string) { fireEvent.change(screen.getByLabelText(label), { target: { value } }); }
async function loaded() { await screen.findByRole("option", { name: agent.name }); }
async function closed() { await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument()); }
async function confirm() { click("Delete"); await closed(); }

it("sign-in retains a valid conversation URL, preferences follow the account, and logout failure is recoverable", async () => {
  window.history.replaceState(null, "", `/?conversation=${conversationId}`);
  const { router } = workspace();
  router.on("GET", "/api/auth/me", failure(401, "Not signed in"))
    .on("POST", "/api/auth/login", failure(401, "Incorrect username or password."))
    .on("PUT", "/api/preferences", { theme: "light", defaultAgentId: agent.id })
    .on("POST", "/api/auth/logout", failure(503, "Logout unavailable"));
  render(<App />);
  await screen.findByRole("heading", { name: "Welcome to Octopi" });
  change("Username", "fixture-user"); change("Password", "fixture-login-password"); click("Sign in");
  expect(await screen.findByRole("alert")).toHaveTextContent("Incorrect username or password.");
  router.on("POST", "/api/auth/login", { user: { id: "user-1", username: "fixture-user" } }); click("Sign in");
  expect(await screen.findByRole("heading", { name: conversation.title })).toBeInTheDocument();
  click("Your account");
  await screen.findByRole("heading", { name: "Account & preferences" });
  change("Appearance", "light"); change("Default agent", agent.id); click("Save preferences");
  await waitFor(() => expect(document.documentElement.dataset.theme).toBe("light"));
  click("Sign out of this device");
  expect(await screen.findByRole("alert")).toHaveTextContent("Logout unavailable");
  click("Dismiss error");
  router.on("POST", "/api/auth/logout", undefined); click("Sign out of this device");
  expect(await screen.findByRole("heading", { name: "Welcome to Octopi" })).toBeInTheDocument();
  expect(window.location.search).toBe("");
});

it("startup and resource errors are visible, empty states stay navigable, and device connectivity and drawer controls work", async () => {
  const { router } = workspace({ providers: [], agents: [], conversations: [] });
  router.on("GET", "/api/auth/me", failure(503, "Authentication unavailable"));
  const { unmount } = render(<App />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Authentication unavailable");
  unmount();
  router.on("GET", "/api/auth/me", { user: { id: "user-1", username: "fixture-user" } })
    .on("GET", "/api/providers", failure(503, "Settings unavailable"));
  render(<App />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Settings unavailable");
  click("Dismiss error"); click("Agents");
  expect(screen.getByText("A model is the first ingredient")).toBeInTheDocument();
  click("Connect a model"); click("Add your first connection"); click("Cancel");
  click("Open menu"); expect(screen.getByRole("button", { name: "Close navigation" })).toBeInTheDocument();
  click("Close menu"); click("Open menu"); click("Close navigation");
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  fireEvent(window, new Event("offline"));
  expect(screen.getByRole("status")).toHaveTextContent("You are offline.");
  online.mockReturnValue(true); fireEvent(window, new Event("online"));
  expect(screen.queryByText(/You are offline. New requests/)).not.toBeInTheDocument();
  click("fixture-user"); expect(screen.getByRole("heading", { name: "Account & preferences" })).toBeInTheDocument();
  act(() => window.dispatchEvent(new Event("octopi:unauthorized")));
  expect(screen.getByRole("heading", { name: "Welcome to Octopi" })).toBeInTheDocument();
});

it("Entra sign-in asks for a work email and displays the authenticated organizational profile", async () => {
  const { router } = workspace();
  router.on("GET", "/api/auth/mode", { mode: "entra" })
    .on("GET", "/api/auth/me", failure(401, "Not signed in"));
  const { unmount } = render(<App />);
  const email = await screen.findByLabelText("Work email address");
  expect(email).toHaveAttribute("type", "email");
  expect(email).toBeRequired();
  expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  unmount();
  router.on("GET", "/api/auth/me", { user: {
    id: "user-1", username: "fixture-user", profile: { displayName: "Directory Name", email: "work@example.test" },
  } });
  render(<App />);
  expect(await screen.findByRole("button", { name: "Directory Name" })).toBeInTheDocument();
  click("Your account");
  expect(await screen.findByText("Organization email: work@example.test")).toBeInTheDocument();
});

it.each([true, false])("a missing sign-in mode gives upgrade guidance (existing session: %s)", async (signedIn) => {
  const { router } = workspace();
  router.on("GET", "/api/auth/mode", failure(signedIn ? 404 : 401, "Not found."));
  if (!signedIn) router.on("GET", "/api/auth/me", failure(401, "Sign in to continue."));
  render(<App />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Rebuild and restart Octopi, then reload this page.");
  expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
  if (signedIn) {
    await loaded();
    expect(screen.getByRole("alert")).toHaveTextContent("Rebuild and restart Octopi");
  }
});

it("agent CRUD, conversation creation/search, exports, and confirmed deletion stay wired to live API results", async () => {
  const { router, state } = workspace();
  render(<App />); await loaded();
  click("Agents"); click("Create agent"); change(/^Starter template/, "research"); click("Save changes"); await closed();
  expect(screen.getByRole("heading", { name: "Research companion" })).toBeInTheDocument();
  click(`Edit ${agent.name}`); change("Description", "Updated fixture purpose"); click("Save changes"); await closed();
  expect(screen.getByText("Updated fixture purpose")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: `Export ${agent.name} JSON` })).toHaveAttribute("href", `/api/agents/${agent.id}/export?format=json`);
  expect(screen.getByRole("link", { name: `Export ${agent.name} skill` })).toHaveAttribute("href", `/api/agents/${agent.id}/export?format=skill`);
  change("Agent for new conversation", addedAgentId); click("New conversation");
  expect(await screen.findByRole("heading", { name: "New conversation 1" })).toBeInTheDocument();
  expect(window.location.search).toContain("conversation=");
  change("Search conversations", "does-not-exist");
  expect(screen.queryByRole("button", { name: new RegExp(conversation.title) })).not.toBeInTheDocument();
  change("Search conversations", "");
  click(`Delete ${conversation.title}`); click("Keep it");
  click(`Delete ${conversation.title}`);
  router.on("DELETE", `/api/conversations/${conversationId}`, failure(503, "Delete unavailable")); click("Delete");
  await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  click("Dismiss error");
  router.handle("DELETE", `/api/conversations/${conversationId}`, () => { state.conversations = state.conversations.filter((item) => item.id !== conversationId); });
  await confirm();
  click("Delete New conversation 1"); await confirm();
  expect(window.location.search).toBe("");
  click("Agents");
  const card = screen.getByRole("heading", { name: agent.name }).closest("article"); if (!card) throw new Error("Missing agent card");
  fireEvent.click(within(card).getByRole("button", { name: "Start conversation" }));
  expect(await screen.findByRole("heading", { name: "New conversation 2" })).toBeInTheDocument();
  click("Octopi home");
  click(new RegExp(`^${agent.name}`));
  expect(await screen.findByRole("heading", { name: "New conversation 3" })).toBeInTheDocument();
  click("Agents"); click("Delete agent Research companion"); await confirm();
  click(`Delete agent ${agent.name}`); await confirm();
  const empty = screen.getByText("Make room for your first agent").closest(".empty-state");
  if (!(empty instanceof HTMLElement)) throw new Error("Missing first-agent empty state");
  fireEvent.click(within(empty).getByRole("button", { name: "Create agent" })); click("Cancel");
});

function packageFile(contents: string) {
  const file = new File([contents], "fixture.agent.json", { type: "application/json" });
  Object.defineProperty(file, "text", { value: async () => contents });
  return file;
}
it("agent imports reject oversized or invalid packages and require an owned connection without enabling requested tools", async () => {
  workspace(); render(<App />); await loaded(); click("Agents");
  const input = screen.getByLabelText("Import agent package");
  click("Import"); fireEvent.change(input, { target: { files: [] } });
  fireEvent.change(input, { target: { files: [packageFile("x".repeat(256 * 1_024 + 1))] } });
  expect(await screen.findByRole("alert")).toHaveTextContent("smaller than 256 KiB");
  click("Dismiss error");
  fireEvent.change(input, { target: { files: [packageFile("{invalid")] } });
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  click("Dismiss error");
  fireEvent.change(input, { target: { files: [packageFile(JSON.stringify({
    format: "octopi.agent", version: 1,
    agent: { name: "Imported fixture", description: "", instructions: "Imported instructions", model: "fixture-model", maxSteps: 4 },
    requiredTools: ["lookup"],
  }))] } });
  expect(await screen.findByLabelText("Agent name")).toHaveValue("Imported fixture");
  expect(screen.getByRole("combobox", { name: /^Model connection/ })).toHaveValue(providerId);
  expect(screen.getByRole("checkbox")).not.toBeChecked();
  click("Save changes"); await closed();
  expect(screen.getByRole("heading", { name: "Imported fixture" })).toBeInTheDocument();
});

it("model connections expose verification state and support add, edit, verify-status, and confirmed removal", async () => {
  const native: ProviderView = { ...provider, id: "88888888-8888-4888-8888-888888888888", name: "Native fixture", kind: "copilot", protocol: "copilot", baseUrl: "", hasKey: false, verification: { ...verified, status: "failed" } };
  const { router } = workspace({ providers: [provider, native] });
  router.on("GET", `/api/providers/${providerId}/verification?model=fixture-model`, { verification: null });
  render(<App />); await loaded(); click("Connections");
  expect(screen.getByText("Model verified")).toBeInTheDocument();
  expect(screen.getByText("Verification failed")).toBeInTheDocument();
  expect(screen.getByText("Isolated GitHub Copilot runtime")).toBeInTheDocument();
  expect(screen.getByText("No credential saved")).toBeInTheDocument();
  const card = screen.getByRole("heading", { name: provider.name }).closest("article"); if (!card) throw new Error("Missing provider card");
  fireEvent.click(within(card).getByRole("button", { name: "Verify model" }));
  click("Refresh verification"); expect(await screen.findByText(/No saved verification matches/)).toBeInTheDocument(); click("Close dialog");
  click(`Edit connection ${provider.name}`); change("Connection name", "Edited fixture connection"); click("Save changes"); await closed();
  expect(screen.getByText("Not verified")).toBeInTheDocument();
  click("Connect model"); change(/^Default model ID/, "fixture-model"); change(/^API key/, "fixture-key"); click("Save changes"); await closed();
  expect(screen.getByRole("heading", { name: "OpenAI" })).toBeInTheDocument();
  click("Delete connection OpenAI"); await confirm();
  click("Delete connection Edited fixture connection"); click("Close dialog");
  expect(screen.getByRole("heading", { name: "Edited fixture connection" })).toBeInTheDocument();
});

it("MCP CRUD and discovery only expose explicitly discovered tools and remove them when the server is deleted", async () => {
  const remote = { name: "mcp_fixture_lookup", displayName: "Remote fixture lookup", description: "A fixture remote tool" };
  const { router } = workspace();
  router.on("POST", `/api/mcp/${mcpId}/tools`, failure(503, "Discovery unavailable"));
  render(<App />); await loaded(); click("Connections");
  fireEvent.click(screen.getByRole("tab", { name: /MCP & data sources/ }));
  expect(screen.getByText("Give your agents a connection to the world")).toBeInTheDocument();
  click("Connect MCP"); change("Server name", "Fixture MCP"); change(/^Streamable HTTP URL/, "https://tools.example/mcp");
  change(/^Authentication headers/, '{"Authorization":"Bearer fixture"}'); click("Save changes"); await closed();
  expect(screen.getByText("Not discovered yet")).toBeInTheDocument();
  click("Discover tools"); expect(await screen.findByRole("alert")).toHaveTextContent("Discovery unavailable");
  router.on("POST", `/api/mcp/${mcpId}/tools`, { tools: [remote, tool] }); click("Discover tools");
  expect(await screen.findByText("2 discovered")).toBeInTheDocument();
  expect(screen.getByText(remote.displayName)).toBeInTheDocument();
  click("Edit MCP Fixture MCP"); change("Server name", "Edited MCP"); click("Save changes"); await closed();
  click("Agents"); click(`Edit ${agent.name}`);
  expect(screen.getByRole("checkbox", { name: new RegExp(remote.displayName) })).not.toBeChecked();
  click("Cancel"); click("Connections"); click("Delete MCP Edited MCP"); await confirm();
  click("Agents"); click(`Edit ${agent.name}`);
  expect(screen.queryByRole("checkbox", { name: new RegExp(remote.displayName) })).not.toBeInTheDocument();
  click("Cancel");
});

it("the integrated first-agent wizard refreshes the workspace and opens its newly created conversation", async () => {
  const { router } = workspace({ agents: [], conversations: [] });
  router.on("GET", `/api/providers/${providerId}/verification?model=fixture-model`, { verification: verified });
  render(<App />);
  await screen.findByRole("button", { name: "Guided setup" });
  await waitFor(() => expect(screen.getByRole("button", { name: "New conversation" })).toBeDisabled());
  click("Guided setup");
  await waitFor(() => expect(screen.getByRole("button", { name: /Use connection/ })).toBeEnabled());
  click(/Use connection/); click("Define agent"); change(/^Starter template/, "knowledge"); click("Save changes");
  await screen.findByText("Your agent is ready."); click("Start first conversation");
  expect(await screen.findByRole("heading", { name: "New conversation 1" })).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(window.location.search).toContain("conversation=");
  click("Agents"); click("Guided setup"); click("Close dialog");
});
