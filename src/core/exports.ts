import type { AgentDefinition } from "./types.ts";

export function exportAgent(agent: AgentDefinition) {
  return {
    format: "octopi.agent" as const,
    version: 1 as const,
    agent: {
      name: agent.name,
      description: agent.description,
      instructions: agent.instructions,
      model: agent.model,
      maxSteps: agent.maxSteps,
    },
    requiredTools: [...agent.enabledTools],
  };
}

export function exportSkill(agent: AgentDefinition): string {
  const name = agent.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "agent";
  return [
    "---",
    `name: ${name}`,
    `description: ${JSON.stringify(agent.description || agent.name)}`,
    "---",
    "",
    agent.instructions,
    "",
  ].join("\n");
}
