import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { ConversationSharing, WorkspacesPanel } from "../../src/client/Collaboration.tsx";
import { memberInputSchema, sharedAgentEditSchema, workspaceInputSchema } from "../../src/shared/contracts.ts";
import { agent, ApiFixture, conversation, conversationId, failure } from "./fixtures.ts";

const options = { shared: true, workspaces: true, memberModeration: true, memberAgentEditing: true, defaultScope: "private" as const };
const id = "77777777-7777-4777-8777-777777777777";
const sharedAgentId = "55555555-5555-4555-8555-555555555555";
const workspace = { id, name: "Engineering", rules: {}, owner: true, canEditAgents: true };
function click(name: string) { fireEvent.click(screen.getByRole("button", { name })); }
function change(label: string, value: string) { fireEvent.change(screen.getByLabelText(label), { target: { value } }); }

it("a workspace owner publishes a personal agent, delegates policy, and can launch a team conversation", async () => {
  const base = `/api/workspaces/${id}`;
  const published = { id: sharedAgentId, name: "Team assistant", description: "", instructions: "Use the team brief.", model: agent.model };
  const collaborator = { id: "member-id", username: "Pat", role: "editor" };
  const detail = { workspace: { ...workspace, rules: { memberAgentEditing: false } }, agents: [] as typeof published[], members: [] as typeof collaborator[] };
  new ApiFixture().handle("GET", base, () => detail)
    .handle("PUT", base, (init) => {
      const body = workspaceInputSchema.parse(JSON.parse(String(init?.body)));
      expect(body.rules.memberAgentEditing).toBe(true);
      detail.workspace.rules.memberAgentEditing = true;
      return { id };
    }).handle("PUT", `${base}/members`, (init) => {
      expect(memberInputSchema.parse(JSON.parse(String(init?.body)))).toEqual({ username: "Pat", role: "editor" });
      detail.members.push(collaborator);
    }).handle("POST", `${base}/agents`, (init) => {
      expect(z.object({ agentId: z.string() }).parse(JSON.parse(String(init?.body))).agentId).toBe(agent.id);
      detail.agents.push(published);
      return { id: sharedAgentId };
    }).handle("PUT", `${base}/agents/${sharedAgentId}`, (init) => {
      const changes = sharedAgentEditSchema.parse(JSON.parse(String(init?.body)));
      Object.assign(published, changes);
    });
  const onCreate = vi.fn();
  render(<WorkspacesPanel workspaces={[workspace]} agents={[agent]} options={options} onCreate={onCreate} onUpdated={vi.fn(async () => {})} />);
  await screen.findByLabelText("Workspace name");
  change("Edit shared agent definitions", "true"); click("Save workspace policy");
  change("Team member username", "Pat"); change("Team role", "editor");
  await waitFor(() => expect(screen.getByRole("button", { name: "Add or update team member" })).toBeEnabled());
  click("Add or update team member");
  expect(await screen.findByRole("button", { name: "Remove Pat" })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("button", { name: "Add or update team member" })).toBeEnabled());
  change("Personal agent to publish", agent.id); click("Publish agent");
  await screen.findByRole("button", { name: "Edit agent" });
  click("Edit agent"); change("Shared agent name", "Updated assistant");
  await waitFor(() => expect(screen.getByRole("button", { name: "Save shared agent" })).toBeEnabled());
  click("Save shared agent");
  expect(await screen.findByText("Updated assistant")).toBeInTheDocument();
  click("Start team conversation");
  expect(onCreate).toHaveBeenCalledWith(sharedAgentId, { scope: "workspace", workspaceId: id });
});

it("conversation sharing displays membership, surfaces failed grants, and revokes access", async () => {
  const base = `/api/conversations/${conversationId}`;
  let members = [{ id: "member-id", username: "Pat", role: "member" }];
  new ApiFixture().handle("GET", `${base}/members`, () => ({ members }))
    .on("PUT", `${base}/members`, failure(404, "No such account"))
    .handle("DELETE", `${base}/members/member-id`, () => { members = []; });
  render(<ConversationSharing conversation={{ ...conversation, collaboration: {
    scope: "shared", workspaceId: null, owner: true, canModerate: true, queued: 0,
  } }} options={options} onClose={vi.fn()} onUpdated={vi.fn(async () => {})} />);
  const dialog = within(screen.getByRole("dialog"));
  expect(await dialog.findByRole("button", { name: "Remove Pat" })).toBeInTheDocument();
  change("Octopi username", "Missing"); click("Add conversation member");
  expect(await dialog.findByRole("alert")).toHaveTextContent("No such account");
  click("Remove Pat");
  await waitFor(() => expect(dialog.queryByRole("button", { name: "Remove Pat" })).not.toBeInTheDocument());
});
