import type { FeatureContext, PlatformAgent } from "../../platform/contracts.js";
import { action, errorPanel, field, formSubmit, node } from "../ui.js";

export function mount(element: HTMLElement, context: FeatureContext) {
  const abort = new AbortController();
  const error = errorPanel();
  const heading = node("h1", "Agents");
  const intro = node("p", "Configure reusable agents. Copy an agent ID to start a conversation.", "hint");
  const columns = node("div", undefined, "columns");
  const listPanel = node("section", undefined, "card");
  const list = node("ul", undefined, "items");
  const editor = node("section", undefined, "card");
  let currentId: string | undefined;
  let disposed = false;
  let listVersion = 0;
  const request = <T>(path: string, init?: RequestInit) => context.request<T>(path, { ...init, signal: abort.signal });

  function edit(agent?: PlatformAgent) {
    currentId = agent?.id;
    editor.replaceChildren();
    editor.append(node("h2", agent ? "Edit agent" : "Create agent"));
    if (agent) {
      const id = node("code", agent.id);
      const copy = action("Copy ID", async () => {
        await navigator.clipboard.writeText(agent.id);
        copy.textContent = "Copied";
      }, error);
      const row = node("div", undefined, "actions");
      row.append(id, copy);
      editor.append(row);
    }
    const form = node("form", undefined, "stack");
    const name = field("Name", agent?.name);
    name.input.required = true;
    name.input.maxLength = 80;
    const description = field("Description", agent?.description, true);
    description.input.maxLength = 500;
    const instructions = field("Instructions", agent?.instructions, true);
    instructions.input.required = true;
    instructions.input.maxLength = 32_000;
    const providerLabel = node("label", "Provider");
    const provider = node("select");
    for (const value of ["openai", "anthropic"]) {
      const option = node("option", value);
      option.value = value;
      provider.append(option);
    }
    provider.value = agent?.provider ?? "openai";
    providerLabel.append(provider);
    const model = field("Model", agent?.model);
    model.input.required = true;
    model.input.maxLength = 200;
    const maxSteps = field("Maximum steps (1–32)", String(agent?.maxSteps ?? 8));
    if (maxSteps.input instanceof HTMLInputElement) {
      maxSteps.input.type = "number";
      maxSteps.input.min = "1";
      maxSteps.input.max = "32";
      maxSteps.input.step = "1";
      maxSteps.input.required = true;
    }
    const tools = field("Enabled tools (optional, comma-separated)", agent?.enabledTools.join(", "));
    const save = node("button", "Save agent", "primary");
    save.type = "submit";
    form.append(name.label, description.label, instructions.label, providerLabel, model.label, maxSteps.label, tools.label, save);
    formSubmit(form, error, async () => {
      const selectedId = agent?.id;
      const enabledTools = tools.input.value.split(",").map(value => value.trim()).filter(Boolean);
      if (enabledTools.some(value => !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) || enabledTools.length > 128) {
        throw new Error("Use up to 128 tool names containing letters, digits, underscores, or hyphens.");
      }
      const result = await request<{ agent: PlatformAgent }>(selectedId ? `/agents/${encodeURIComponent(selectedId)}` : "/agents", {
        method: selectedId ? "PUT" : "POST",
        body: JSON.stringify({
          name: name.input.value.trim(),
          description: description.input.value,
          instructions: instructions.input.value,
          provider: provider.value,
          model: model.input.value.trim(),
          maxSteps: Number(maxSteps.input.value),
          enabledTools,
        }),
      });
      if (disposed) return;
      if (currentId === selectedId) edit(result.agent);
      await refresh();
    });
    editor.append(form);
    if (agent) editor.append(action("Delete agent", async () => {
      if (!window.confirm(`Delete "${agent.name}"? Existing conversations keep their agent snapshot.`)) return;
      await request<void>(`/agents/${encodeURIComponent(agent.id)}`, { method: "DELETE" });
      if (disposed) return;
      if (currentId === agent.id) edit();
      await refresh();
    }, error));
  }
  async function refresh() {
    const version = ++listVersion;
    const result = await request<{ agents: PlatformAgent[] }>("/agents");
    if (disposed || version !== listVersion) return;
    list.replaceChildren();
    if (!result.agents.length) list.append(node("li", "No agents yet. Create your first agent."));
    for (const agent of result.agents) {
      const item = node("li");
      const select = action(agent.name, () => { error.textContent = ""; edit(agent); }, error);
      item.append(select, node("small", `${agent.provider} · ${agent.model}`));
      list.append(item);
    }
  }
  listPanel.append(node("h2", "Your agents"), action("New agent", () => edit(), error), action("Refresh", refresh, error), list);
  columns.append(listPanel, editor);
  element.replaceChildren(heading, intro, error, columns);
  edit();
  void refresh().catch(cause => { if (!disposed) error.textContent = cause instanceof Error ? cause.message : String(cause); });
  return () => { disposed = true; abort.abort(); element.replaceChildren(); };
}
