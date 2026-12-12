import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AgentEditor, McpEditor, ProviderEditor } from "../../src/client/editors.tsx";
import { Modal } from "../../src/client/components.tsx";
import { agentSchema } from "../../src/shared/contracts.ts";
import type { McpInput, ProviderInput } from "../../src/shared/contracts.ts";
import { agent, deferred, provider, tool } from "./fixtures.ts";

function change(label: RegExp, value: string) { fireEvent.change(screen.getByLabelText(label), { target: { value } }); }
function save() { fireEvent.click(screen.getByRole("button", { name: "Save changes" })); }

it("a model editor applies each preset, accepts custom protocols, and saves without blocking the browser", async () => {
  const pending = deferred<void>(), onSave = vi.fn(() => pending.promise), onClose = vi.fn();
  render(<ProviderEditor onSave={onSave} onClose={onClose} />);
  for (const kind of ["copilot", "claude", "grok", "muse", "openai", "byok"]) {
    fireEvent.change(screen.getByRole("combobox", { name: /^Provider/ }), { target: { value: kind } });
    if (kind === "copilot") {
      expect(screen.queryByLabelText(/^API base URL/)).not.toBeInTheDocument();
      expect(screen.getByLabelText(/^GitHub token/)).toBeRequired();
    } else expect(screen.getByLabelText(/^API base URL/)).toBeRequired();
  }
  change(/^Connection name/, "Custom fixture");
  change(/^API protocol/, "anthropic");
  change(/^API base URL/, "https://model.example");
  change(/^Default model ID/, "fixture-model");
  change(/^API key/, "fixture-key");
  save();
  expect(screen.getByRole("button", { name: "Saving..." })).toBeDisabled();
  expect(onSave).toHaveBeenCalledWith({
    name: "Custom fixture", kind: "byok", protocol: "anthropic", baseUrl: "https://model.example",
    defaultModel: "fixture-model", apiKey: "fixture-key",
  }, undefined);
  pending.resolve();
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
});

it("editing keeps a saved key unless explicitly removed, supports embedded forms, and surfaces failed saves", async () => {
  const onSave = vi.fn<(input: ProviderInput, id?: string) => Promise<void>>(async () => {}), onClose = vi.fn();
  render(<ProviderEditor initial={provider} onSave={onSave} onClose={onClose} embedded />);
  save();
  await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
  expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("apiKey");
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("checkbox", { name: "Remove saved credential" }));
  expect(screen.getByLabelText(/^API key/)).toBeDisabled();
  save();
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
  expect(onSave.mock.calls[1]?.[0]).toHaveProperty("apiKey", null);
  fireEvent.click(screen.getByRole("checkbox", { name: "Remove saved credential" }));
  onSave.mockRejectedValueOnce(new Error("Fixture save unavailable"));
  save();
  expect(await screen.findByRole("alert")).toHaveTextContent("Fixture save unavailable");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onClose).toHaveBeenCalledOnce();
});

it("agent templates populate editable drafts without enabling tools, and connection changes select their model", async () => {
  const onSave = vi.fn(async () => {}), onClose = vi.fn();
  const second = { ...provider, id: "44444444-4444-4444-8444-444444444444", name: "Second connection", defaultModel: "second-model" };
  render(<AgentEditor providers={[provider, second]} tools={[tool]} onSave={onSave} onClose={onClose} />);
  change(/^Starter template/, "research");
  expect(screen.getByLabelText("Agent name")).toHaveValue("Research companion");
  expect(screen.getByRole("checkbox")).not.toBeChecked();
  change(/^Starter template/, "");
  expect(screen.getByLabelText("Agent name")).toHaveValue("Research companion");
  change(/^Agent name/, "Custom purpose");
  change(/^Description/, "Fixture description");
  change(/^Instructions/, "Fixture instructions");
  change(/^Model connection/, second.id);
  expect(screen.getByLabelText("Model ID")).toHaveValue("second-model");
  change(/^Model ID/, "override-model");
  change(/^Maximum model steps/, "4");
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("checkbox"));
  save();
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
    name: "Custom purpose", description: "Fixture description", instructions: "Fixture instructions",
    providerId: second.id, model: "override-model", maxSteps: 4, enabledTools: [],
  }), undefined);
});

it("existing agents retain unresolved tool references until explicitly disabled and expose save failures", async () => {
  const onSave = vi.fn(async () => { throw new Error("Agent save failed"); }), onClose = vi.fn();
  render(<AgentEditor initial={{ ...agent, enabledTools: ["missing_tool"] }} providers={[provider]} tools={[tool]} onSave={onSave} onClose={onClose} />);
  expect(screen.queryByLabelText(/^Starter template/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("checkbox", { name: /^Previously enabled tool/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /^Fixture lookup/ }));
  save();
  expect(await screen.findByRole("alert")).toHaveTextContent("Agent save failed");
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ enabledTools: ["lookup"] }), agent.id);
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onClose).toHaveBeenCalledOnce();
});

it("embedded agent creation can lock a verified connection and handles empty connection and tool lists", async () => {
  const onSave = vi.fn(async () => {}), onClose = vi.fn();
  const { rerender } = render(<AgentEditor providers={[]} tools={[]} onSave={onSave} onClose={onClose} />);
  expect(screen.getByText(/Connect an MCP server and discover/)).toBeInTheDocument();
  expect(screen.getByLabelText("Model ID")).toHaveValue("");
  rerender(<AgentEditor key="fixed" initial={agentSchema.parse(agent)} providers={[provider]} tools={[]} onSave={onSave} onClose={onClose} embedded fixedConnection />);
  expect(screen.getByRole("combobox", { name: /^Model connection/ })).toBeDisabled();
  expect(screen.getByLabelText("Model ID")).toHaveAttribute("readonly");
  save();
  await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
  expect(onClose).not.toHaveBeenCalled();
});

it("MCP editing distinguishes kept, cleared, and replaced headers and rejects malformed JSON before saving", async () => {
  const onSave = vi.fn<(input: McpInput, id?: string) => Promise<void>>(async () => {}), onClose = vi.fn();
  const { rerender } = render(<McpEditor onSave={onSave} onClose={onClose} />);
  change(/^Server name/, "Fixture MCP");
  change(/^Streamable HTTP URL/, "https://tools.example/mcp");
  change(/^Authentication headers/, "{broken");
  save();
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  expect(onSave).not.toHaveBeenCalled();
  change(/^Authentication headers/, '{"Authorization":"Bearer fixture"}');
  save();
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(onSave).toHaveBeenCalledWith({ name: "Fixture MCP", url: "https://tools.example/mcp", headers: { Authorization: "Bearer fixture" } }, undefined);
  rerender(<McpEditor key="edit" initial={{ id: "mcp-1", name: "Saved MCP", url: "https://tools.example/mcp", headerNames: ["Authorization"] }} onSave={onSave} onClose={onClose} />);
  expect(screen.getByText(/Saved: Authorization/)).toBeInTheDocument();
  save();
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
  expect(onSave.mock.calls[1]?.[0]).not.toHaveProperty("headers");
  change(/^Authentication headers/, "{}");
  onSave.mockRejectedValueOnce(new Error("MCP save failed"));
  save();
  expect(await screen.findByRole("alert")).toHaveTextContent("MCP save failed");
  expect(onSave.mock.calls[2]?.[0]).toHaveProperty("headers", {});
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onClose).toHaveBeenCalledTimes(3);
});

it("dialogs close on cancellation, the backdrop, and the explicit close control, but not content clicks", () => {
  const onClose = vi.fn();
  const { unmount } = render(<Modal title="Fixture dialog" onClose={onClose}><button>Content action</button></Modal>);
  const dialog = screen.getByRole("dialog");
  expect(dialog).toHaveAttribute("open");
  fireEvent.click(screen.getByRole("button", { name: "Content action" }));
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(dialog);
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));
  expect(onClose).toHaveBeenCalledTimes(3);
  unmount();
  expect(dialog).not.toHaveAttribute("open");
});
