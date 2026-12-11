import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "./types.ts";

export interface McpConnectionOptions {
  id: string;
  name: string;
  url: string;
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

export function mcpToolName(serverId: string, name: string): string {
  return `${mcpToolPrefix(serverId)}${createHash("sha256").update(name).digest("hex").slice(0, 28)}`;
}

export function mcpToolPrefix(serverId: string): string {
  return `mcp_${createHash("sha256").update(serverId).digest("hex").slice(0, 24)}_`;
}

export async function connectMcp(options: McpConnectionOptions) {
  const client = new Client({ name: "octopi", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(options.url), {
    requestInit: { headers: options.headers ?? {}, redirect: "error" },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    reconnectionOptions: {
      maxReconnectionDelay: 3_000,
      initialReconnectionDelay: 1_000,
      reconnectionDelayGrowFactor: 1.5,
      maxRetries: 0,
    },
  });
  try {
    await client.connect(transport, { timeout: 15_000, ...(options.signal ? { signal: options.signal } : {}) });
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, {
        timeout: 15_000, ...(options.signal ? { signal: options.signal } : {}),
      });
      for (const tool of page.tools) {
        tools.push({
          name: mcpToolName(options.id, tool.name),
          displayName: `${options.name} / ${tool.name}`,
          description: tool.description ?? tool.name,
          inputSchema: tool.inputSchema,
          requiresApproval: true,
          execute: async (input, signal) => {
            const result = await client.callTool({ name: tool.name, arguments: input }, undefined, {
              signal, timeout: 120_000,
            });
            const content = JSON.stringify(result);
            if (result.isError) throw new Error(`MCP tool reported an error: ${content.slice(0, 4_096)}`);
            return content;
          },
        });
      }
      if (tools.length > 1_000) throw new Error("MCP server exposed more than 1,000 tools.");
      cursor = page.nextCursor;
    } while (cursor);
    return { tools, close: () => client.close() };
  } catch (error) {
    try {
      await client.close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "MCP connection and cleanup failed.");
    }
    throw error;
  }
}
