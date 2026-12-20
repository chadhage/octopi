import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import cors from "@fastify/cors";
import proxy from "@fastify/http-proxy";
import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { OutgoingHttpHeaders } from "node:http";
import { agentInput, compositionSchema, turnInput } from "./contracts.ts";
import type { PlatformAgent } from "./contracts.ts";
import type { Configuration } from "./config.ts";
import type { Authenticate } from "./auth.ts";
import { bearer, HttpError } from "./auth.ts";
import type { Database } from "./db.ts";
import { owner } from "./db.ts";
import { ExecutionStore } from "./store.ts";

export interface AppOptions {
  config: Configuration;
  authenticate?: Authenticate;
  db?: Database;
  ready?: () => Promise<void>;
  fetch?: typeof globalThis.fetch;
  logger?: boolean;
}
const identifier = z.string().uuid();
function routeId(request: FastifyRequest, key = "id"): string {
  return identifier.parse((request.params as Record<string, unknown>)[key]);
}
function terminal(status: string) { return !["queued", "running"].includes(status); }

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const { config, db } = options;
  const app = Fastify({
    logger: options.logger === false ? false : {
      level: process.env.LOG_LEVEL ?? "info",
      redact: ["req.headers.authorization", "req.headers.cookie", "res.headers.set-cookie"],
      serializers: {
        req: (request: { method: string; url: string; id: string }) =>
          ({ method: request.method, path: request.url.split("?")[0], requestId: request.id }),
      },
    },
    bodyLimit: 256 * 1024,
    genReqId: () => randomUUID(),
    requestTimeout: 30_000,
  });
  const stopping = new AbortController();
  app.addHook("preClose", async () => { stopping.abort(); });
  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
    reply.header("cache-control", "no-store");
    // No internal identity assertions are accepted, including when a gateway was bypassed.
    for (const key of Object.keys(request.headers)) {
      if (/^(x-octopi-|x-user-|x-auth-|x-forwarded-|forwarded$)/i.test(key)) delete request.headers[key];
    }
  });
  app.setErrorHandler((error: unknown, _request, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: "Invalid request", code: "invalid_request" });
    if (error instanceof HttpError) return reply.code(error.statusCode).send({ error: error.message });
    const statusCode = error && typeof error === "object" && "statusCode" in error ? error.statusCode : undefined;
    return reply.code(typeof statusCode === "number" && statusCode >= 400 && statusCode < 500 ? statusCode : 500)
      .send({ error: "Request failed" });
  });
  if (config.webOrigin && config.service !== "gateway") {
    await app.register(cors, { origin: config.webOrigin, methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      allowedHeaders: ["authorization", "content-type", "last-event-id"], exposedHeaders: ["x-request-id"] });
  }
  app.get("/health", async () => ({ status: "ok", service: config.service }));
  app.get("/ready", async (_request, reply) => {
    try {
      if (db && config.service === "workspace") {
        await db.query("SELECT id,issuer,subject,agent,updated_at FROM platform_agents LIMIT 0");
      }
      if (db && ["execution", "worker"].includes(config.service)) {
        await db.query(`SELECT c.id,c.messages,r.id,r.lease_token,r.deadline,q.id,e.id,a.id
          FROM platform_conversations c,platform_runs r,platform_commands q,platform_events e,platform_approvals a LIMIT 0`);
      }
    } catch { return reply.code(503).send({ status: "not_ready", reason: "database_schema_unavailable" }); }
    try {
      await options.ready?.();
      return { status: "ready", service: config.service };
    } catch { return reply.code(503).send({ status: "not_ready", reason: "dependency_unavailable" }); }
  });
  if (config.service === "composition") {
    app.get("/api/composition", async () => compositionSchema.parse({
      version: 1,
      identity: { authority: config.issuer, clientId: config.clientId, scope: config.scope },
      features: [
        { id: "agents", name: "Agents", version: 1, module: "/features/agents.js", api: "/api/workspace" },
        { id: "conversations", name: "Conversations", version: 1, module: "/features/conversations.js", api: "/api/execution" },
      ],
    }));
  }
  if (config.service === "gateway") {
    for (const [prefix, upstream] of [
      ["/api/composition", config.compositionUrl], ["/api/workspace", config.workspaceUrl],
      ["/api/execution", config.executionUrl],
    ]) {
      await app.register(proxy, {
        upstream: upstream!, prefix: prefix!, rewritePrefix: prefix!,
        http2: false,
        replyOptions: {
          rewriteRequestHeaders: (request, headers) => {
            const clean = { ...headers };
            for (const key of Object.keys(clean)) {
              if (/^(x-octopi-|x-user-|x-auth-|x-forwarded-|forwarded$)/i.test(key)) delete clean[key];
            }
            clean["x-request-id"] = request.id;
            return clean;
          },
        },
      });
    }
  }
  const authenticate: Authenticate = options.authenticate ?? (async () => { throw new HttpError(503, "Identity unavailable"); });
  if (config.service === "workspace") {
    if (!db) throw new Error("Workspace database required");
    await app.register(async (routes) => {
      routes.addHook("preHandler", async (request) => { await authenticate(request); });
      routes.get("/agents", async (request) => {
        const principal = await authenticate(request);
        const result = await db.query<{ agent: PlatformAgent }>(`SELECT agent || jsonb_build_object('id',id::text) AS agent
          FROM platform_agents WHERE issuer=$1 AND subject=$2 ORDER BY updated_at DESC LIMIT 200`, owner(principal));
        return { agents: result.rows.map((row) => row.agent) };
      });
      routes.post("/agents", async (request, reply) => {
        const principal = await authenticate(request);
        const agent = { ...agentInput.parse(request.body), id: randomUUID() };
        await db.query(`INSERT INTO platform_agents(id,issuer,subject,agent) VALUES($1,$2,$3,$4)`,
          [agent.id, ...owner(principal), JSON.stringify(agent)]);
        return reply.code(201).send({ agent });
      });
      routes.get("/agents/:id", async (request) => {
        const principal = await authenticate(request);
        const agent = (await db.query<{ agent: PlatformAgent }>(`SELECT agent || jsonb_build_object('id',id::text) AS agent
          FROM platform_agents WHERE id=$1 AND issuer=$2 AND subject=$3`, [routeId(request), ...owner(principal)])).rows[0]?.agent;
        if (!agent) throw new HttpError(404, "Agent not found");
        return { agent };
      });
      routes.put("/agents/:id", async (request) => {
        const principal = await authenticate(request);
        const agent = { ...agentInput.parse(request.body), id: routeId(request) };
        const result = await db.query(`UPDATE platform_agents SET agent=$4,updated_at=now()
          WHERE id=$1 AND issuer=$2 AND subject=$3 RETURNING id`, [agent.id, ...owner(principal), JSON.stringify(agent)]);
        if (!result.rows.length) throw new HttpError(404, "Agent not found");
        return { agent };
      });
      routes.delete("/agents/:id", async (request, reply) => {
        const principal = await authenticate(request);
        const result = await db.query(`DELETE FROM platform_agents WHERE id=$1 AND issuer=$2 AND subject=$3 RETURNING id`,
          [routeId(request), ...owner(principal)]);
        if (!result.rows.length) throw new HttpError(404, "Agent not found");
        return reply.code(204).send();
      });
    }, { prefix: "/api/workspace" });
  }
  if (config.service === "execution") {
    if (!db) throw new Error("Execution database required");
    const store = new ExecutionStore(db);
    await app.register(async (routes) => {
      routes.addHook("preHandler", async (request) => { await authenticate(request); });
      routes.get("/conversations", async (request) => ({ conversations: await store.list(await authenticate(request)) }));
      routes.post("/conversations", async (request, reply) => {
        const principal = await authenticate(request);
        const { agentId } = z.strictObject({ agentId: identifier }).parse(request.body);
        const response = await (options.fetch ?? fetch)(new URL(`api/workspace/agents/${agentId}`, config.workspaceUrl), {
          headers: { authorization: `Bearer ${bearer(request)}` }, redirect: "error", signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new HttpError(response.status === 404 ? 404 : 502, "Workspace agent is unavailable");
        const body = z.object({ agent: agentInput.extend({ id: identifier }) }).parse(await response.json());
        return reply.code(201).send({ conversation: await store.create(principal, body.agent) });
      });
      routes.get("/conversations/:id", async (request) => store.detail(await authenticate(request), routeId(request)));
      routes.post("/conversations/:id/turns", async (request, reply) => {
        const body = turnInput.parse(request.body);
        return reply.code(202).send({ run: await store.turn(await authenticate(request), routeId(request), body.input, body.requestId) });
      });
      routes.get("/runs/:id", async (request) => {
        const run = await store.run(await authenticate(request), routeId(request));
        return { run, approvals: await store.approvals(run.id) };
      });
      routes.post("/runs/:id/cancel", async (request) => ({ run: await store.cancel(await authenticate(request), routeId(request)) }));
      routes.post("/runs/:id/approvals/:approvalId", async (request) => {
        const { approved } = z.strictObject({ approved: z.boolean() }).parse(request.body);
        await store.approve(await authenticate(request), routeId(request), routeId(request, "approvalId"), approved);
        return { ok: true };
      });
      routes.get("/runs/:id/events", async (request, reply) => {
        const principal = await authenticate(request);
        const id = routeId(request);
        await store.run(principal, id);
        const query = z.object({ after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional() }).parse(request.query);
        const header = request.headers["last-event-id"];
        let after = query.after ?? z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).parse(header ?? 0);
        const disconnected = new AbortController();
        reply.raw.on("close", () => { disconnected.abort(); });
        const signal = AbortSignal.any([disconnected.signal, stopping.signal, AbortSignal.timeout(300_000)]);
        reply.hijack();
        reply.raw.writeHead(200, {
          ...(reply.getHeaders() as OutgoingHttpHeaders), "content-type": "text/event-stream", "cache-control": "no-store",
          connection: "keep-alive", "x-accel-buffering": "no",
        });
        try {
          while (!signal.aborted) {
            // Revalidate expiration/signature during long-lived connections.
            await authenticate(request);
            // Terminal status and its event commit together. Read events after observing status.
            const run = await store.run(principal, id);
            const events = await store.events(id, after);
            for (const event of events) {
              const accepted = reply.raw.write(`id: ${event.id}\nevent: run\ndata: ${JSON.stringify(event)}\n\n`);
              after = event.id;
              if (!accepted) {
                await Promise.race([
                  new Promise<void>((resolve) => reply.raw.once("drain", resolve)),
                  delay(10_000, undefined, { signal }).then(() => { throw new Error("SSE backpressure timeout"); }),
                ]);
              }
            }
            if (events.length < 200 && terminal(run.status)) break;
            if (!events.length) reply.raw.write(": heartbeat\n\n");
            if (events.length < 200) await delay(750, undefined, { signal });
          }
        } catch { /* Reconnect and replay from the last durable event ID. */ }
        finally { reply.raw.end(); }
      });
    }, { prefix: "/api/execution" });
  }
  return app;
}
