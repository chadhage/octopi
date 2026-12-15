import { expect, test } from "./fixtures.ts";
import type { APIRequestContext, Page } from "@playwright/test";
import { z } from "zod";
import { agent } from "../fixtures.ts";

const username = "browser-test";
const password = "Local-fixture-password-123!";
const apiKey = "local-fixture-key-not-a-real-credential";
const fixtureSchema = z.object({ modelBaseUrl: z.string(), mcpUrl: z.string(), toolExecutions: z.number() });
const idSchema = z.object({ id: z.string() });

async function login(page: Page, address = "/", accountName = username) {
  await page.goto(address);
  await page.getByLabel("Username", { exact: true }).fill(accountName);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Your account", exact: true })).toBeVisible();
}

async function post(request: APIRequestContext, baseURL: string, path: string, data?: unknown) {
  const response = await request.post(path, { headers: { origin: new URL(baseURL).origin }, ...(data === undefined ? {} : { data }) });
  expect(response.ok(), await response.text()).toBeTruthy();
  return response;
}

async function makeConversation(page: Page, baseURL: string, tools = false) {
  const fixture = fixtureSchema.parse(await (await page.request.get("/api/e2e/config")).json());
  const providerId = idSchema.parse(await (await post(page.request, baseURL, "/api/providers", {
    name: "E2E model", kind: "byok", protocol: "openai", baseUrl: fixture.modelBaseUrl,
    defaultModel: "fixture-model", apiKey,
  })).json()).id;
  const enabledTools: string[] = [];
  if (tools) {
    const serverId = idSchema.parse(await (await post(page.request, baseURL, "/api/mcp", { name: "E2E notes", url: fixture.mcpUrl })).json()).id;
    const catalog = z.object({ tools: z.array(z.object({ name: z.string() })) }).parse(
      await (await post(page.request, baseURL, `/api/mcp/${serverId}/tools`)).json(),
    );
    const tool = catalog.tools[0];
    if (!tool) throw new Error("The fixture exposed no tools.");
    enabledTools.push(tool.name);
  }
  const agentId = idSchema.parse(await (await post(page.request, baseURL, "/api/agents", {
    ...agent, name: tools ? "E2E tool agent" : "E2E assistant", providerId, enabledTools,
  })).json()).id;
  const id = idSchema.parse(await (await post(page.request, baseURL, "/api/conversations", { agentId })).json()).id;
  return { id, fixture, agentId };
}

test("organizational sign-in sends the work email and preserves the conversation link", async ({ page }) => {
  const conversation = "12345678-1234-4234-8234-123456789abc";
  await page.route("**/api/auth/mode", (route) => route.fulfill({ json: { mode: "entra" } }));
  await page.route("**/api/auth/entra/start?*", (route) => route.fulfill({ body: "Sign-in fixture" }));
  await page.goto(`/?conversation=${conversation}`);
  await page.getByLabel("Work email address").fill("worker+octopi@example.test");
  await page.getByRole("button", { name: "Sign in with Microsoft Entra" }).click();
  await page.waitForURL("**/api/auth/entra/start?*");
  const query = new URL(page.url()).searchParams;
  expect(query.get("email")).toBe("worker+octopi@example.test");
  expect(query.get("conversation")).toBe(conversation);
});

test("sign-in and session refresh work on both documented loopback addresses", async ({ browser, baseURL }) => {
  if (!baseURL) throw new Error("Missing test base URL.");
  for (const host of ["127.0.0.1", "localhost"]) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const address = new URL(baseURL); address.hostname = host;
      await page.goto(address.href);
      await page.getByLabel("Username", { exact: true }).fill(username);
      await page.getByLabel("Password", { exact: true }).fill("incorrect-fixture-password");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.getByRole("alert")).toContainText("Incorrect username or password.");
      await login(page, address.href);
      await page.reload();
      await expect(page.getByRole("button", { name: "Your account", exact: true })).toBeVisible();
    } finally { await context.close(); }
  }
});

test("guided setup verifies real protocol inference, creates an opt-in template, and streams a first reply", async ({ page }) => {
  await login(page);
  const fixture = fixtureSchema.parse(await (await page.request.get("/api/e2e/config")).json());
  await page.getByRole("button", { name: "Guided setup", exact: true }).click();
  const wizard = page.getByRole("dialog", { name: "Create your first successful agent", exact: true });
  await wizard.getByRole("combobox", { name: "Provider", exact: true }).selectOption("byok");
  await wizard.getByRole("textbox", { name: "Connection name", exact: true }).fill("Guided fixture model");
  await wizard.getByRole("textbox", { name: /^API base URL/ }).fill(fixture.modelBaseUrl);
  await wizard.getByRole("textbox", { name: /^Default model ID/ }).fill("fixture-model");
  await wizard.getByLabel(/^API key/).fill("invalid-fixture-key");
  await wizard.getByRole("button", { name: "Save changes", exact: true }).click();
  const testButton = wizard.getByRole("button", { name: "Send test message", exact: true });
  await expect(testButton).toBeDisabled();
  await wizard.getByRole("checkbox", { name: /^I authorize one test message/ }).check();
  await testButton.click();
  await expect(wizard.getByRole("alert")).toContainText("PROVIDER_AUTH_FAILED");
  await wizard.getByRole("button", { name: "Back", exact: true }).click();
  await wizard.getByRole("button", { name: "Edit connection", exact: true }).click();
  await wizard.getByLabel(/^API key/).fill(apiKey);
  await wizard.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(testButton).toBeDisabled();
  await wizard.getByRole("button", { name: "Discover models", exact: true }).click();
  await expect(wizard.getByRole("combobox", { name: "Discovered models", exact: true })).toBeVisible();
  await expect(wizard.getByRole("button", { name: "Define agent", exact: true })).toBeDisabled();
  await wizard.getByRole("checkbox", { name: /^I authorize one test message/ }).check();
  await testButton.click();
  await expect(wizard.getByRole("status").filter({ hasText: "Verified fixture-model" })).toBeVisible();
  await wizard.getByRole("combobox", { name: "Discovered models", exact: true }).selectOption("fixture-secondary");
  await expect(wizard.getByRole("button", { name: "Define agent", exact: true })).toBeDisabled();
  await wizard.getByRole("combobox", { name: "Discovered models", exact: true }).selectOption("fixture-model");
  await wizard.getByRole("button", { name: "Refresh verification", exact: true }).click();
  await wizard.getByRole("button", { name: "Define agent", exact: true }).click();
  await wizard.getByRole("combobox", { name: /^Starter template/ }).selectOption("writing");
  await expect(wizard.getByRole("textbox", { name: "Agent name", exact: true })).toHaveValue("Writing partner");
  await expect(wizard.locator('input[type="checkbox"]:checked')).toHaveCount(0);
  await wizard.getByRole("button", { name: "Save changes", exact: true }).click();
  await wizard.getByRole("button", { name: "Start first conversation", exact: true }).click();
  await expect(wizard).not.toBeVisible();
  await page.getByRole("textbox", { name: "Message your agent", exact: true }).fill("Help me write a short introduction");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.getByText(/Fixture response: Help me write a short introduction/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel run", exact: true })).not.toBeVisible();
  await page.reload();
  await expect(page.getByText(/Fixture response: Help me write a short introduction/)).toBeVisible();
  await page.getByRole("button", { name: "Run history", exact: true }).click();
  const history = page.getByRole("dialog", { name: "Run history", exact: true });
  await expect(history.locator(".run-metrics").getByText("completed", { exact: true })).toBeVisible();
  await expect(history.getByText("12", { exact: true })).toBeVisible();
});

test("tool approval can be resumed on a phone-sized second session and its history survives refresh", async ({ page, browser, baseURL }) => {
  if (!baseURL) throw new Error("Missing test base URL.");
  await login(page);
  const { id } = await makeConversation(page, baseURL, true);
  await page.goto(`/?conversation=${id}`);
  await page.getByRole("textbox", { name: "Message your agent", exact: true }).fill("Read the workspace note");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.getByRole("region", { name: "Tool approval", exact: true })).toBeVisible();
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const other = await phone.newPage();
    await login(other, `${baseURL}/?conversation=${id}`);
    await expect(other.getByRole("region", { name: "Tool approval", exact: true })).toBeVisible();
    await other.getByRole("button", { name: "Allow this call", exact: true }).click();
    await expect(other.getByText(/The approved MCP tool returned your workspace note/)).toBeVisible();
    expect(await other.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBeTruthy();
    await other.reload();
    await other.getByRole("button", { name: "Run history", exact: true }).click();
    const history = other.getByRole("dialog", { name: "Run history", exact: true });
    await history.getByText("approval resolved", { exact: true }).click();
    await expect(history.getByText(`Approved by ${username}.`, { exact: true })).toBeVisible();
  } finally { await phone.close(); }
  await expect(page.getByText(/The approved MCP tool returned your workspace note/)).toBeVisible();
});

test("different accounts collaborate live and queue a turn behind a pending approval", async ({ page, browser, baseURL }) => {
  if (!baseURL) throw new Error("Missing test base URL.");
  await login(page);
  const { id } = await makeConversation(page, baseURL, true);
  await page.goto(`/?conversation=${id}`);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  const sharing = page.getByRole("dialog", { name: "Conversation sharing" });
  await sharing.getByRole("button", { name: "Enable sharing" }).click();
  await sharing.getByLabel("Octopi username").fill("collaborator");
  await sharing.getByRole("button", { name: "Add conversation member" }).click();
  await expect(sharing.getByRole("button", { name: "Remove collaborator" })).toBeVisible();
  await sharing.getByRole("button", { name: "Close dialog" }).click();
  const context = await browser.newContext();
  try {
    const member = await context.newPage();
    await login(member, `${baseURL}/?conversation=${id}`, "collaborator");
    await expect(member.getByText("Multiplayer live", { exact: true })).toBeVisible();
    await page.getByRole("textbox", { name: "Message your agent" }).fill("The owner's prompt");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(member.getByRole("log").getByText("The owner's prompt", { exact: true })).toBeVisible();
    const memberApproval = member.getByRole("region", { name: "Tool approval" });
    await expect(memberApproval).toBeVisible();
    await expect(memberApproval.getByRole("button", { name: "Deny", exact: true })).toHaveCount(0);
    await member.getByRole("textbox", { name: "Message your agent" }).fill("The collaborator's prompt");
    await member.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("1 queued turn", { exact: true })).toBeVisible();
    await expect(page.getByRole("log").getByText("collaborator", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Share", exact: true }).click();
    await sharing.getByLabel("Approve tools and cancel runs").selectOption("true");
    await sharing.getByRole("button", { name: "Save permissions" }).click();
    const deny = memberApproval.getByRole("button", { name: "Deny", exact: true });
    await expect(deny).toBeVisible();
    await sharing.getByRole("button", { name: "Close dialog" }).click();
    await deny.click();
    await expect(page.getByText("The tool request was denied. No tool was executed.", { exact: true })).toBeVisible();
    await expect(page.getByText("1 queued turn", { exact: true })).toHaveCount(0);
    await page.getByRole("region", { name: "Tool approval" }).getByRole("button", { name: "Deny", exact: true }).click();
    await expect(member.getByText("The tool request was denied. No tool was executed.", { exact: true })).toHaveCount(2);
  } finally { await context.close(); }
});

test("unpublishing changes an open team chat to read-only without losing history", async ({ page, baseURL }) => {
  if (!baseURL) throw new Error("Missing test base URL.");
  await login(page);
  const { agentId } = await makeConversation(page, baseURL, true);
  const workspace = idSchema.parse(await (await post(page.request, baseURL, "/api/workspaces", { name: "Live team" })).json());
  const catalog = `/api/workspaces/${workspace.id}/agents`;
  const published = idSchema.parse(await (await post(page.request, baseURL, catalog, { agentId })).json());
  const chat = idSchema.parse(await (await post(page.request, baseURL, "/api/conversations", {
    agentId: published.id, destination: { scope: "workspace", workspaceId: workspace.id },
  })).json());
  await page.goto(`/?conversation=${chat.id}`);
  await expect(page.getByText("Multiplayer live", { exact: true })).toBeVisible();
  const composer = page.getByRole("textbox", { name: "Message your agent" });
  await composer.fill("Keep this prompt in history");
  await page.getByRole("button", { name: "Send message" }).click();
  const approval = page.getByRole("region", { name: "Tool approval" });
  await expect(approval.getByRole("button", { name: "Allow this call" })).toBeEnabled();
  const removed = await page.request.delete(`${catalog}/${published.id}`, { headers: { origin: new URL(baseURL).origin } });
  expect(removed.status()).toBe(204);
  await expect(page.getByText("Read-only: the team agent was unpublished.", { exact: true })).toBeVisible();
  await expect(composer).toBeDisabled();
  await expect(approval.getByRole("button", { name: "Allow this call" })).toHaveCount(0);
  await expect(page.getByRole("log").getByText("Keep this prompt in history", { exact: true })).toBeVisible();
});

test("a plugin installs a personal skill and an MCP tool, then removal preserves the chat", async ({ page, baseURL }) => {
  if (!baseURL) throw new Error("Missing test base URL.");
  await login(page);
  const { fixture } = await makeConversation(page, baseURL);
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await page.getByLabel("Import plugin package").setInputFiles({
    name: "travel.octopi-plugin.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({
      format: "octopi.plugin.v1", id: "travel", version: "1.0.0", name: "Travel",
      skills: [{ id: "itinerary", name: "Itinerary", instructions: "Look up the travel note." }],
      connections: [{ id: "notes", name: "Travel notes", url: fixture.mcpUrl, tools: ["read_workspace_note"] }],
    })),
  });
  const preview = page.getByRole("dialog", { name: "Review Travel" });
  await expect(preview.getByText(/MCP: Travel notes/)).toBeVisible();
  await preview.getByRole("button", { name: "Install plugin" }).click();
  await page.getByRole("button", { name: "Start skill: Itinerary" }).click();
  const composer = page.getByRole("textbox", { name: "Message your agent" });
  await composer.fill("Read my workspace note");
  await page.getByRole("button", { name: "Send message" }).click();
  await page.getByRole("button", { name: "Allow this call" }).click();
  await expect(page.getByText(/The approved MCP tool returned your workspace note/)).toBeVisible();
  const chat = page.url();
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await page.getByRole("button", { name: "Remove Travel", exact: true }).click();
  await page.getByRole("dialog", { name: "Remove Travel?" }).getByRole("button", { name: "Remove plugin" }).click();
  await expect(page.getByText("No plugins installed.")).toBeVisible();
  await page.goto(chat);
  await expect(page.getByText(/Read-only: a plugin used by this conversation was removed/)).toBeVisible();
  await expect(composer).toBeDisabled();
  await expect(page.getByText(/The approved MCP tool returned your workspace note/)).toBeVisible();
});

test("denied tools do not execute and slow runs can be cancelled", async ({ page, baseURL }) => {
  if (!baseURL) throw new Error("Missing test base URL.");
  await login(page);
  const { id, fixture } = await makeConversation(page, baseURL, true);
  await page.goto(`/?conversation=${id}`);
  await page.getByRole("textbox", { name: "Message your agent", exact: true }).fill("Read another note");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await page.getByRole("button", { name: "Deny", exact: true }).click();
  await expect(page.getByRole("button", { name: "Cancel run", exact: true })).not.toBeVisible();
  const after = fixtureSchema.parse(await (await page.request.get("/api/e2e/config")).json());
  expect(after.toolExecutions).toBe(fixture.toolExecutions);
  const plain = await makeConversation(page, baseURL);
  await page.goto(`/?conversation=${plain.id}`);
  await page.getByRole("textbox", { name: "Message your agent", exact: true }).fill("A slow response to test cancellation");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await page.getByRole("button", { name: "Cancel run", exact: true }).click();
  await expect(page.getByRole("button", { name: "Cancel run", exact: true })).not.toBeVisible();
  await page.reload();
  await expect(page.getByText("Run cancelled.", { exact: true })).toBeVisible();
});

test("operations diagnostics are downloadable without credentials and mobile settings do not overflow", async ({ page }) => {
  await login(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Account & preferences", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Database ready" })).toBeVisible();
  const report = await page.request.get("/api/diagnostics");
  expect(report.ok()).toBeTruthy();
  expect(await report.text()).not.toContain(apiKey);
  expect(await report.text()).not.toContain(password);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download diagnostics", exact: true }).click();
  expect((await download).suggestedFilename()).toBe("octopi-diagnostics.json");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBeTruthy();
});
