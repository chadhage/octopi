import { test, expect } from "@playwright/test";

test("the built shell composes independent features and sends authenticated turns", async ({ page }) => {
  const issuer = "https://identity.example.test";
  await page.addInitScript(({ issuer }) => {
    sessionStorage.setItem(`oidc.user:${issuer}:octopi-web`, JSON.stringify({
      access_token: "browser-fixture-token",
      token_type: "Bearer",
      scope: "openid profile octopi-api",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      profile: { iss: issuer, sub: "browser-user", name: "Browser user", aud: "octopi-web" },
    }));
  }, { issuer });
  const modules: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/features/")) modules.push(new URL(request.url()).pathname);
  });
  const agent = {
    id: "c2d6414a-0d64-40aa-a856-c5df871c68b4", name: "Browser agent", description: "",
    instructions: "Help", provider: "openai", model: "fixture-model", maxSteps: 8, enabledTools: [],
  };
  const conversation = { id: "chat-1", title: "Browser conversation", agent };
  let created = false;
  let completed = false;
  await page.route("**/api/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/composition") {
      await route.fulfill({ json: {
        version: 1, identity: { authority: issuer, clientId: "octopi-web", scope: "openid profile octopi-api" },
        features: [
          { id: "agents", name: "Agents", version: 1, module: "/features/agents.js", api: "/api/workspace" },
          { id: "conversations", name: "Conversations", version: 1, module: "/features/conversations.js", api: "/api/execution" },
        ],
      } });
      return;
    }
    expect(request.headers().authorization).toBe("Bearer browser-fixture-token");
    if (path === "/api/workspace/agents") {
      await route.fulfill({ json: { agents: [agent] } });
    } else if (path === "/api/execution/conversations") {
      if (request.method() === "POST") {
        expect(request.postDataJSON()).toEqual({ agentId: agent.id });
        created = true;
        await route.fulfill({ status: 201, json: { conversation } });
      } else {
        await route.fulfill({ json: { conversations: created ? [conversation] : [] } });
      }
    } else if (path.endsWith("/turns")) {
      expect(request.postDataJSON()).toEqual({ input: "Hello from the composite SPA", requestId: expect.any(String) });
      completed = true;
      await route.fulfill({ status: 202, json: { run: { id: "run-1", status: "queued", error: null } } });
    } else if (path === "/api/execution/runs/run-1") {
      await route.fulfill({ json: { run: { id: "run-1", status: "completed", error: null }, approvals: [] } });
    } else if (path === "/api/execution/conversations/chat-1") {
      await route.fulfill({ json: {
        conversation, activeRun: null, approvals: [],
        messages: completed ? [{ role: "assistant", content: "Built microapp reply <script>not executable</script>" }] : [],
      } });
    } else {
      await route.fulfill({ status: 404, json: { error: "Unexpected fixture route" } });
    }
  });
  await page.goto("/");
  await expect(page.getByText("Signed in as Browser user")).toBeVisible();
  await expect(page.getByRole("button", { name: "Browser agent", exact: true })).toBeVisible();
  expect(modules).toEqual(["/features/agents.js"]);
  await page.getByRole("button", { name: "Conversations", exact: true }).click();
  await page.getByLabel("Agent ID").fill(agent.id);
  await page.getByRole("button", { name: "New conversation", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Browser conversation" })).toBeVisible();
  await page.getByLabel("Message", { exact: true }).fill("Hello from the composite SPA");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByText("Built microapp reply <script>not executable</script>")).toBeVisible();
  expect(modules).toContain("/features/conversations.js");
  await expect(page.locator("#app script")).toHaveCount(0);
});
