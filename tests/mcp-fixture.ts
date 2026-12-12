import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { openaiChunk } from "./fixtures.ts";

export async function startToolServer() {
  let executions = 0;
  const errors: unknown[] = [];
  const server = createServer((request, response) => {
    const serve = async () => {
      if (request.url === "/v1/models" || request.url === "/v1/chat/completions") {
        if (request.headers.authorization !== "Bearer local-fixture-key-not-a-real-credential") {
          response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({
            error: { message: "Invalid fixture credential", type: "authentication_error" },
          }));
          return;
        }
      }
      if (request.url === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          object: "list",
          data: ["fixture-model", "fixture-secondary"].map((id) => ({ id, object: "model", created: 1, owned_by: "local-fixture" })),
        }));
        return;
      }
      if (request.url === "/v1/chat/completions") {
        let body = "";
        for await (const chunk of request) body += String(chunk);
        const input = z.object({
          model: z.string(),
          messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
          tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
        }).parse(JSON.parse(body));
        if (!["fixture-model", "fixture-secondary"].includes(input.model)) {
          response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({
            error: { message: "Unknown fixture model", type: "invalid_request_error" },
          }));
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        const latest = input.messages.at(-1);
        const name = input.tools?.[0]?.function.name;
        if (name && latest?.role !== "tool") {
          response.write(`data: ${JSON.stringify(openaiChunk({
            tool_calls: [{ index: 0, id: "browser-call", type: "function", function: { name, arguments: '{"topic":"cross-device"}' } }],
          }, "tool_calls"))}\n\n`);
        } else {
          let text = latest?.role === "tool"
            ? String(latest.content).includes("was denied") ? "The tool request was denied. No tool was executed." :
              "The approved MCP tool returned your workspace note. Your conversation is stored on the server and can be reopened on another device."
            : `Fixture response: ${String(latest?.content)}. This local test uses no external model service.`;
          if (String(latest?.content).toLowerCase().includes("slow")) text = text.repeat(30);
          const pieces = text.match(/.{1,14}/g) ?? [];
          for (let index = 0; index < pieces.length; index++) {
            if (response.destroyed) return;
            response.write(`data: ${JSON.stringify(openaiChunk({ content: pieces[index] }, index === pieces.length - 1 ? "stop" : null))}\n\n`);
            await new Promise((resolve) => setTimeout(resolve, 35));
          }
        }
        response.write(`data: ${JSON.stringify({
          ...openaiChunk({}), choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        })}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }
      if (request.url !== "/mcp") { response.writeHead(404).end(); return; }
      const mcp = new McpServer({ name: "Octopi local test tools", version: "1.0.0" });
      mcp.registerTool("read_workspace_note", {
        description: "Read a test-only workspace note.",
        inputSchema: { topic: z.string() },
      }, async ({ topic }) => {
        executions++;
        return { content: [{ type: "text", text: `Workspace note for ${topic}: conversations follow the account.` }] };
      });
      const transport = new StreamableHTTPServerTransport({});
      await mcp.connect(transport);
      response.on("close", () => { mcp.close().catch((error: unknown) => errors.push(error)); });
      await transport.handleRequest(request, response);
    };
    serve().catch((error: unknown) => {
      errors.push(error);
      if (!response.headersSent) response.writeHead(500);
      response.end("Local test fixture failed.");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local test server address.");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    executions: () => executions,
    errors,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}
