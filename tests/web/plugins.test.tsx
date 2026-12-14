import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { PluginsPanel } from "../../src/client/Plugins.tsx";
import { ApiFixture, failure, provider } from "./fixtures.ts";

const id = "77777777-7777-4777-8777-777777777777";
const manifest = {
  format: "octopi.plugin.v1", id: "travel", version: "1.0.0", name: "Travel",
  description: "Plan itineraries.", skills: [{ id: "plan", name: "Itinerary", instructions: "Review itineraries." }],
  agents: [{ id: "planner", name: "Planner", instructions: "Help plan.", skills: ["plan"] }],
  connections: [{ id: "records", name: "Records", url: "https://records.example/mcp", tools: ["lookup"] }],
  tools: ["weather"],
};
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

it("reviews a catalog package, launches with the selected model, shares it and confirms removal", async () => {
  let installed = false;
  const updated = vi.fn(async () => {});
  const open = vi.fn();
  const connections = vi.fn();
  new ApiFixture()
    .handle("GET", "/api/plugins", () => ({ catalog: [manifest], installed: installed ? [{ id, manifest }] : [] }))
    .handle("POST", "/api/plugins", (init) => {
      expect(JSON.parse(String(init?.body))).toEqual(manifest);
      installed = true; return { id };
    }).handle("POST", `/api/plugins/${id}/conversations`, (init) => {
      expect(JSON.parse(String(init?.body))).toEqual({ kind: "agent", capabilityId: "planner", providerId: provider.id });
      return { id };
    }).handle("DELETE", `/api/plugins/${id}`, () => { installed = false; });
  render(<PluginsPanel providers={[provider]} onUpdated={updated} onOpen={open} onConnections={connections} />);
  const search = await screen.findByRole("searchbox", { name: "Search plugin catalog" });
  fireEvent.change(search, { target: { value: "unknown" } });
  expect(screen.queryByRole("button", { name: "Review Travel" })).toBeNull();
  fireEvent.change(search, { target: { value: "itineraries" } });
  click("Review Travel");
  const preview = screen.getByRole("dialog", { name: "Review Travel" });
  expect(within(preview).getByText(/https:\/\/records.example\/mcp/)).toBeInTheDocument();
  click("Install plugin");
  const share = await screen.findByRole("link", { name: "Share Travel package" });
  expect(share).toHaveAttribute("href", `/api/plugins/${id}/export`);
  click("Manage connections");
  expect(connections).toHaveBeenCalledWith("mcp");
  click("Start agent: Planner");
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith(id));
  click("Remove Travel");
  expect(screen.getByRole("dialog", { name: "Remove Travel?" })).toBeInTheDocument();
  click("Remove plugin");
  expect(await screen.findByText("No plugins installed.")).toBeInTheDocument();
});

it("rejects malformed imports and shows install failures in the package preview", async () => {
  const connections = vi.fn();
  new ApiFixture().on("GET", "/api/plugins", { catalog: [], installed: [{ id, manifest }] })
    .on("POST", "/api/plugins", failure(409, "Already installed."));
  render(<PluginsPanel providers={[]} onUpdated={async () => {}} onOpen={() => {}} onConnections={connections} />);
  expect(await screen.findByRole("button", { name: "Start skill: Itinerary" })).toBeDisabled();
  click("Connect a model to start plugin chats");
  expect(connections).toHaveBeenCalledWith("models");
  const input = screen.getByLabelText("Import plugin package");
  const file = (text: string) => ({ name: "plugin.json", size: text.length, text: async () => text });
  fireEvent.change(input, { target: { files: [file("x".repeat(131_073))] } });
  expect(await screen.findByRole("alert")).toHaveTextContent("128 KiB");
  fireEvent.change(input, { target: { files: [file(JSON.stringify(manifest))] } });
  const preview = await screen.findByRole("dialog", { name: "Review Travel" });
  click("Install plugin");
  expect(await within(preview).findByRole("alert")).toHaveTextContent("Already installed.");
  click("Close dialog");
  expect(screen.queryByRole("alert")).toBeNull();
});
