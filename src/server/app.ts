import { existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import Fastify from "fastify";
import type { FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import staticFiles from "@fastify/static";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  agentSchema, conversationDestinationSchema, conversationRulesSchema, loginSchema, mcpSchema, memberInputSchema,
  newPasswordSchema, preferencesSchema, providerSchema, sharedAgentEditSchema, workspaceInputSchema,
} from "../shared/contracts.ts";
import type { UserView } from "../shared/contracts.ts";
import { connectMcp } from "../core/mcp.ts";
import { exportAgent, exportSkill } from "../core/exports.ts";
import { hashPassword, verifyPassword } from "./crypto.ts";
import { loadConfig, validateEndpoint } from "./config.ts";
import type { ServerConfig } from "./config.ts";
import { HttpError } from "./errors.ts";
import { RunManager } from "./runs.ts";
import type { BackendFactory } from "./runs.ts";
import { Store } from "./store.ts";
import { Connections } from "./connections.ts";
import { diagnostics, readiness } from "./operations.ts";
import { registerEntra } from "./entra.ts";
import { sessionCookieFor } from "./auth-cookies.ts";
import { createIsolatedTools } from "./tool-runner.ts";
import type { PodmanCommand } from "./tool-runner.ts";
import { maxPluginBytes, pluginCatalogSchema, pluginLaunchSchema, pluginManifestSchema } from "../shared/plugins.ts";
import { Plugins } from "./plugins.ts";

declare module "fastify" {
  interface FastifyRequest {
    user: UserView | null;
    sessionId: string | null;
  }
}

export interface CreateAppOptions {
  config?: ServerConfig;
  backendFactory?: BackendFactory;
  toolCommand?: PodmanCommand;
  fetch?: typeof globalThis.fetch;
  logger?: boolean;
  approvalTimeout?: number;
  entraFetch?: typeof globalThis.fetch;
}

const resourceParams = z.object({ id: z.string().uuid() });
const getId = (request: FastifyRequest) => resourceParams.parse(request.params).id;
function owner(request: FastifyRequest): string {
  if (!request.user) throw new HttpError(401, "Sign in to continue.");
  return request.user.id;
}

export async function createApp(options: CreateAppOptions = {}) {
  const config = options.config ?? loadConfig();
  const pluginCatalog = pluginCatalogSchema.parse(config.pluginCatalog ?? []);
  const sessionCookie = sessionCookieFor(config.publicOrigin);
  const app = Fastify({
    logger: options.logger === false ? false : {
      redact: ["req.headers.authorization", "req.headers.cookie", "res.headers.set-cookie"],
      serializers: {
        req: (request) => ({
          method: request.method, url: request.url.startsWith("/api/auth/entra/") ? request.url.replace(/\?.*$/, "") : request.url,
          hostname: request.hostname, remoteAddress: request.ip, remotePort: request.socket.remotePort ?? 0,
        }),
      },
    },
    bodyLimit: 256 * 1_024,
    trustProxy: config.trustProxy,
    requestTimeout: 30_000,
  });
  const tools = await createIsolatedTools(config.isolatedTools, (container) => {
    app.log.error({ container }, "Could not remove isolated tool container");
  }, options.toolCommand);
  const store = new Store(config.database, config.encryptionKey, config);
  const dummyHash = await hashPassword(randomBytes(32).toString("base64"));
  const runs = new RunManager({
    store, config, logger: app.log,
    ...(options.backendFactory ? { backendFactory: options.backendFactory } : {}),
    tools,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.approvalTimeout ? { approvalTimeout: options.approvalTimeout } : {}),
  });
  const connections = new Connections(store, runs.backendFactory, config.allowedOrigins);
  const plugins = new Plugins(store, config.allowedOrigins, new Set(tools.map(({ name }) => name)));
  const streams = new Set<ServerResponse>();
  const allowedOrigins = new Set([
    config.publicOrigin,
    ...(!config.production ? ["http://localhost:5173", "http://127.0.0.1:5173"] : []),
  ]);
  if (!config.production) {
    const publicUrl = new URL(config.publicOrigin);
    const loopbackHosts = ["localhost", "127.0.0.1"];
    if (loopbackHosts.includes(publicUrl.hostname)) {
      for (const hostname of loopbackHosts) {
        publicUrl.hostname = hostname;
        allowedOrigins.add(publicUrl.origin);
      }
    }
  }
  app.decorateRequest("user", null);
  app.decorateRequest("sessionId", null);
  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"],
        imgSrc: ["'self'", "data:"], connectSrc: ["'self'"], workerSrc: ["'self'"],
        objectSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'self'"],
        formAction: ["'self'"], upgradeInsecureRequests: config.production ? [] : null,
      },
    },
    hsts: config.production,
  });
  await app.register(rateLimit, { max: 240, timeWindow: "1 minute" });

  const tenantHost = config.instanceId ? new URL(config.publicOrigin).host : undefined;
  app.addHook("onRequest", async (request, reply) => {
    if (tenantHost && request.headers.host?.toLowerCase() !== tenantHost) {
      throw new HttpError(421, "This host is not configured for this Octopi instance.");
    }
    if (!request.url.startsWith("/api/")) return;
    reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      const requestOrigin = request.headers.origin;
      if (!requestOrigin || !allowedOrigins.has(requestOrigin)) {
        throw new HttpError(403, "The request origin is not allowed.");
      }
    }
    const pathname = request.url.split("?")[0];
    if (pathname === "/api/health" || pathname === "/api/ready" || pathname === "/api/auth/mode" ||
      pathname === "/api/auth/entra/start" || pathname === "/api/auth/entra/callback") return;
    const token = request.cookies[sessionCookie.name];
    const session = token ? store.getSession(token, config.entra?.tenantId) : undefined;
    if (session) {
      const { sessionId, ...user } = session;
      request.user = user;
      request.sessionId = sessionId;
    }
    if (pathname !== "/api/auth/login" && !session) {
      throw new HttpError(401, "Sign in to continue.");
    }
  });

  app.setErrorHandler((error: unknown, request, reply) => {
    if (error instanceof z.ZodError) {
      return reply.code(400).send({ error: error.issues.slice(0, 3).map((issue) =>
        `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ") });
    }
    if (error instanceof HttpError) return reply.code(error.statusCode).send({
      error: error.message, ...(error.code ? { code: error.code } : {}),
    });
    const status = error instanceof Error && "statusCode" in error && typeof error.statusCode === "number"
      ? error.statusCode : 500;
    if (status >= 400 && status < 500) {
      return reply.code(status).send({ error: error instanceof Error ? error.message : "Invalid request." });
    }
    request.log.error({ err: error }, "Request failed");
    return reply.code(500).send({ error: "The server could not complete the request. Check the server logs." });
  });

  app.get("/api/health", async () => ({ status: "ok" }));
  app.get("/api/ready", async (_request, reply) => {
    const result = readiness(store, app.log);
    return reply.code(result.status === "ready" ? 200 : 503).send(result);
  });
  app.get("/api/diagnostics", async (request, reply) => {
    reply.header("Content-Disposition", 'attachment; filename="octopi-diagnostics.json"');
    return diagnostics(store, runs, app.log, owner(request));
  });
  app.get("/api/auth/mode", async () => ({ mode: config.entra ? "entra" : "standalone" }));
  registerEntra(app, store, config, options.entraFetch);
  app.post("/api/auth/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (config.entra) throw new HttpError(403, "This server requires Microsoft Entra sign-in.");
    const input = loginSchema.parse(request.body);
    const user = store.findUser(input.username);
    const valid = await verifyPassword(input.password, user?.passwordHash === "entra-only" ? dummyHash : user?.passwordHash ?? dummyHash);
    if (!user || !valid || user.passwordHash === "entra-only") throw new HttpError(401, "Incorrect username or password.");
    const session = store.createSession(user.id, request.headers["user-agent"] ?? "API client");
    reply.setCookie(sessionCookie.name, session.token, { ...sessionCookie.options, expires: new Date(session.expiresAt) });
    return { user: { id: user.id, username: user.username } };
  });
  app.get("/api/auth/me", async (request) => ({ user: request.user }));
  app.get("/api/preferences", async (request) => store.getPreferences(owner(request)));
  app.put("/api/preferences", async (request) => {
    const input = preferencesSchema.parse(request.body);
    const destination = input.conversationDestination;
    if (destination && destination.scope !== "private") {
      store.collaboration.requireScope(owner(request), destination.scope);
      if (destination.scope === "workspace") store.collaboration.workspaceDetail(owner(request), destination.workspaceId);
    }
    store.savePreferences(owner(request), input);
    return input;
  });
  app.post("/api/auth/logout", async (request, reply) => {
    if (request.sessionId) store.deleteSession(owner(request), request.sessionId);
    reply.clearCookie(sessionCookie.name, sessionCookie.options);
    return reply.code(204).send();
  });
  app.get("/api/account/sessions", async (request) => ({
    sessions: store.listSessions(owner(request)).map((session) => ({
      ...session, current: session.id === request.sessionId,
    })),
  }));
  app.delete("/api/account/sessions/:id", async (request, reply) => {
    store.deleteSession(owner(request), getId(request));
    if (getId(request) === request.sessionId) reply.clearCookie(sessionCookie.name, sessionCookie.options);
    return reply.code(204).send();
  });
  app.post("/api/account/password", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (config.entra) throw new HttpError(403, "Your password is managed by Microsoft Entra.");
    const input = z.object({ currentPassword: z.string().max(1_024), newPassword: newPasswordSchema }).parse(request.body);
    const user = store.getUser(owner(request));
    if (!await verifyPassword(input.currentPassword, user.passwordHash)) {
      throw new HttpError(403, "The current password is incorrect.");
    }
    if (!request.sessionId) throw new HttpError(401, "Sign in to continue.");
    store.changePassword(user.id, await hashPassword(input.newPassword), request.sessionId);
    return reply.code(204).send();
  });

  function validateProvider(input: z.infer<typeof providerSchema>) {
    if ((input.kind === "copilot") !== (input.protocol === "copilot")) {
      throw new HttpError(400, "The Copilot connection must use the Copilot SDK protocol.");
    }
    if (input.protocol !== "copilot") {
      try { validateEndpoint(input.baseUrl, config.allowedOrigins); }
      catch (error) { throw new HttpError(400, error instanceof Error ? error.message : "Invalid provider endpoint."); }
    }
  }
  app.get("/api/providers", async (request) => ({ providers: store.listProviders(owner(request)) }));
  app.get("/api/providers/:id/models", async (request) => connections.models(owner(request), getId(request)));
  app.get("/api/providers/:id/verification", async (request) => {
    const provider = store.getProvider(owner(request), getId(request));
    const { model } = z.object({ model: z.string().trim().min(1).max(200).default(provider.defaultModel) }).parse(request.query);
    return { verification: store.getConnectionCheck(owner(request), provider.id, model) };
  });
  app.post("/api/providers/:id/test", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request) => {
    const provider = store.getProvider(owner(request), getId(request));
    const input = z.object({
      model: z.string().trim().min(1).max(200).default(provider.defaultModel),
      allowBillableTest: z.literal(true),
    }).parse(request.body);
    return connections.test(owner(request), provider.id, input.model);
  });
  app.post("/api/providers", async (request, reply) => {
    const input = providerSchema.parse(request.body);
    validateProvider(input);
    const id = store.saveProvider(owner(request), input);
    return reply.code(201).send({ id });
  });
  app.put("/api/providers/:id", async (request) => {
    const input = providerSchema.parse(request.body);
    validateProvider(input);
    store.getProvider(owner(request), getId(request));
    return { id: store.saveProvider(owner(request), input, getId(request)) };
  });
  app.delete("/api/providers/:id", async (request, reply) => {
    store.deleteProvider(owner(request), getId(request));
    return reply.code(204).send();
  });
  app.get("/api/agents", async (request) => ({ agents: store.listAgents(owner(request)) }));
  app.post("/api/agents", async (request, reply) => {
    const id = store.saveAgent(owner(request), agentSchema.parse(request.body));
    return reply.code(201).send({ id });
  });
  app.put("/api/agents/:id", async (request) => {
    store.getAgent(owner(request), getId(request));
    return { id: store.saveAgent(owner(request), agentSchema.parse(request.body), getId(request)) };
  });
  app.delete("/api/agents/:id", async (request, reply) => {
    store.deleteAgent(owner(request), getId(request));
    return reply.code(204).send();
  });
  app.get("/api/agents/:id/export", async (request, reply) => {
    const agent = store.getAgent(owner(request), getId(request));
    const { format } = z.object({ format: z.enum(["json", "skill"]).default("json") }).parse(request.query);
    if (format === "skill") {
      return reply.type("text/markdown").header("Content-Disposition", 'attachment; filename="SKILL.md"')
        .send(exportSkill(agent));
    }
    return reply.header("Content-Disposition", 'attachment; filename="agent.octopi.json"').send(exportAgent(agent));
  });
  app.get("/api/tools", async () => ({
    tools: runs.tools.map((tool) => ({
      name: tool.name, displayName: tool.displayName ?? tool.name, description: tool.description,
    })),
  }));
  app.get("/api/plugins", async (request) => ({ catalog: pluginCatalog, installed: plugins.list(owner(request)) }));
  app.post("/api/plugins", { bodyLimit: maxPluginBytes }, async (request, reply) => {
    const manifest = pluginManifestSchema.parse(request.body);
    return reply.code(201).send({ id: plugins.install(owner(request), manifest) });
  });
  app.get("/api/plugins/:id/export", async (request, reply) => {
    const { manifest } = plugins.get(owner(request), getId(request));
    return reply.header("Content-Disposition", `attachment; filename="${manifest.id}.octopi-plugin.json"`).send(manifest);
  });
  app.post("/api/plugins/:id/conversations", async (request, reply) => {
    const id = plugins.start(owner(request), getId(request), pluginLaunchSchema.parse(request.body));
    return reply.code(201).send({ id });
  });
  app.delete("/api/plugins/:id", async (request, reply) => {
    const userId = owner(request);
    plugins.remove(userId, getId(request));
    runs.revokeRemovedPluginRuns(userId);
    return reply.code(204).send();
  });
  app.get("/api/mcp", async (request) => ({ servers: store.listMcp(owner(request)) }));
  function validateMcp(input: z.infer<typeof mcpSchema>) {
    try {
      validateEndpoint(input.url, config.allowedOrigins);
      if (input.headers) {
        if (Object.keys(input.headers).length > 32) throw new Error("At most 32 MCP headers are allowed.");
        for (const name of Object.keys(input.headers)) {
          if (/^(host|connection|content-length|transfer-encoding|upgrade|proxy-.*)$/i.test(name)) {
            throw new Error(`The ${name} header is not allowed.`);
          }
        }
        new Headers(input.headers);
      }
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "Invalid MCP configuration.");
    }
  }
  app.post("/api/mcp", async (request, reply) => {
    const input = mcpSchema.parse(request.body);
    validateMcp(input);
    return reply.code(201).send({ id: store.saveMcp(owner(request), input) });
  });
  app.put("/api/mcp/:id", async (request) => {
    const input = mcpSchema.parse(request.body);
    validateMcp(input);
    store.getMcp(owner(request), getId(request));
    return { id: store.saveMcp(owner(request), input, getId(request)) };
  });
  app.delete("/api/mcp/:id", async (request, reply) => {
    store.deleteMcp(owner(request), getId(request));
    return reply.code(204).send();
  });
  app.post("/api/mcp/:id/tools", async (request) => {
    const settings = store.getMcp(owner(request), getId(request));
    let connection: Awaited<ReturnType<typeof connectMcp>>;
    try { connection = await connectMcp({ ...settings, fetch: runs.fetch, signal: AbortSignal.timeout(30_000) }); }
    catch (error) {
      let message = error instanceof Error ? error.message : "MCP discovery failed.";
      for (const secret of Object.values(settings.headers)) {
        if (secret) message = message.replaceAll(secret, "[redacted]");
      }
      request.log.warn({ error: message.slice(0, 1_000), serverId: settings.id }, "MCP discovery failed");
      throw new HttpError(502, "MCP discovery failed. Check the endpoint, allowed origin, authentication, and server logs.");
    }
    try {
      return { tools: connection.tools.map((tool) => ({
        name: tool.name, displayName: tool.displayName ?? tool.name, description: tool.description,
      })) };
    } finally { await connection.close(); }
  });

  const collaboration = store.collaboration;
  const memberParams = resourceParams.extend({ memberId: z.string().uuid() });
  const workspaceAgentParams = resourceParams.extend({ agentId: z.string().uuid() });
  const agentIdBody = z.object({ agentId: z.string().uuid() });
  app.get("/api/workspaces/:id", async (request) => collaboration.workspaceDetail(owner(request), getId(request)));
  app.post("/api/workspaces", async (request, reply) => reply.code(201).send({
    id: collaboration.saveWorkspace(owner(request), workspaceInputSchema.parse(request.body)),
  }));
  app.put("/api/workspaces/:id", async (request) => ({
    id: collaboration.saveWorkspace(owner(request), workspaceInputSchema.parse(request.body), getId(request)),
  }));
  app.put("/api/workspaces/:id/members", async (request, reply) => {
    const { username, role } = memberInputSchema.parse(request.body);
    collaboration.setWorkspaceMember(owner(request), getId(request), username, role);
    return reply.code(204).send();
  });
  app.delete("/api/workspaces/:id/members/:memberId", async (request, reply) => {
    const { id, memberId } = memberParams.parse(request.params);
    collaboration.removeWorkspaceMember(owner(request), id, memberId);
    return reply.code(204).send();
  });
  app.post("/api/workspaces/:id/agents", async (request, reply) => {
    const { agentId } = agentIdBody.parse(request.body);
    return reply.code(201).send({ id: collaboration.publishAgent(owner(request), getId(request), agentId) });
  });
  app.put("/api/workspaces/:id/agents/:agentId", async (request, reply) => {
    const { id, agentId } = workspaceAgentParams.parse(request.params);
    collaboration.editWorkspaceAgent(owner(request), id, agentId, sharedAgentEditSchema.parse(request.body));
    return reply.code(204).send();
  });
  app.delete("/api/workspaces/:id/agents/:agentId", async (request, reply) => {
    const { id, agentId } = workspaceAgentParams.parse(request.params);
    runs.unpublishAgent(owner(request), id, agentId);
    return reply.code(204).send();
  });
  app.get("/api/conversations", async (request) => {
    const userId = owner(request);
    return { conversations: store.listConversations(userId), workspaces: collaboration.listWorkspaces(userId),
      collaboration: collaboration.options(userId) };
  });
  app.post("/api/conversations", async (request, reply) => {
    const userId = owner(request);
    const { agentId, destination, memberModeration } = agentIdBody.extend({
      destination: conversationDestinationSchema.optional(), memberModeration: z.boolean().optional(),
    }).parse(request.body);
    const target = destination ?? store.getPreferences(userId).conversationDestination ??
      { scope: collaboration.options(userId).defaultScope };
    return reply.code(201).send({ id: store.createConversation(userId, agentId, target, memberModeration) });
  });
  app.get("/api/conversations/:id/members", async (request) => ({ members: collaboration.conversationMembers(owner(request), getId(request)) }));
  app.put("/api/conversations/:id/sharing", async (request, reply) => {
    const { shared, memberModeration } = conversationRulesSchema.extend({ shared: z.boolean() }).parse(request.body);
    collaboration.setConversationSharing(owner(request), getId(request), shared, memberModeration);
    return reply.code(204).send();
  });
  app.put("/api/conversations/:id/members", async (request, reply) => {
    const { username } = memberInputSchema.pick({ username: true }).parse(request.body);
    collaboration.addConversationMember(owner(request), getId(request), username);
    return reply.code(204).send();
  });
  app.delete("/api/conversations/:id/members/:memberId", async (request, reply) => {
    const { id, memberId } = memberParams.parse(request.params);
    collaboration.removeConversationMember(owner(request), id, memberId);
    return reply.code(204).send();
  });
  app.get("/api/conversations/:id", async (request) => store.conversationDetail(owner(request), getId(request)));
  app.get("/api/conversations/:id/live", async (request, reply) => {
    const userId = owner(request);
    const id = getId(request);
    collaboration.requireConversation(userId, id);
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff",
    });
    streams.add(reply.raw);
    let version = "";
    let heartbeat = Date.now();
    const poll = () => {
      if (reply.raw.destroyed || reply.raw.writableEnded || reply.raw.writableNeedDrain) return;
      try {
        const session = store.getSession(request.cookies[sessionCookie.name] ?? "", config.entra?.tenantId);
        const current = session && collaboration.conversation(userId, id);
        if (!current) {
          reply.raw.end(`data: ${JSON.stringify({ type: "revoked" })}\n\n`);
          return;
        }
        const nextVersion = `${current.revision}:${current.canModerate}`;
        if (nextVersion !== version) {
          version = nextVersion;
          reply.raw.write(`data: ${JSON.stringify({ type: "changed", revision: current.revision })}\n\n`);
        } else if (Date.now() - heartbeat >= 15_000) {
          heartbeat = Date.now();
          reply.raw.write(": heartbeat\n\n");
        }
      } catch (error) {
        request.log.warn({ err: error, conversationId: id }, "Conversation event stream failed");
        reply.raw.end(`data: ${JSON.stringify({ type: "error" })}\n\n`);
      }
    };
    const timer = setInterval(poll, 200);
    reply.raw.on("close", () => { clearInterval(timer); streams.delete(reply.raw); });
    poll();
  });
  app.get("/api/conversations/:id/runs", async (request) => ({ runs: store.listRuns(owner(request), getId(request)) }));
  app.delete("/api/conversations/:id", async (request, reply) => {
    store.deleteConversation(owner(request), getId(request));
    return reply.code(204).send();
  });
  app.post("/api/conversations/:id/runs", async (request, reply) => {
    const { input } = z.object({ input: z.string().trim().min(1).max(32_000) }).parse(request.body);
    const run = runs.start(owner(request), getId(request), input);
    return reply.code(202).send({
      id: run.id, conversationId: run.conversationId,
      assistantMessageId: run.assistantMessageId, status: run.status,
    });
  });
  app.get("/api/runs/:id", async (request) => {
    const run = store.getRun(owner(request), getId(request));
    return {
      id: run.id, conversationId: run.conversationId,
      assistantMessageId: run.assistantMessageId, status: run.status,
    };
  });
  app.get("/api/runs/:id/trace", async (request) => {
    const { after } = z.object({ after: z.coerce.number().int().min(0).default(0) }).parse(request.query);
    return store.trace(owner(request), getId(request), after);
  });
  app.post("/api/runs/:id/cancel", async (request, reply) => {
    runs.cancel(owner(request), getId(request));
    return reply.code(204).send();
  });
  app.post("/api/runs/:id/approvals/:approvalId", async (request, reply) => {
    const { id, approvalId } = resourceParams.extend({ approvalId: z.string().uuid() }).parse(request.params);
    const { approved } = z.object({ approved: z.boolean() }).parse(request.body);
    runs.decide(owner(request), id, approvalId, approved, request.user?.username);
    return reply.code(204).send();
  });
  app.get("/api/runs/:id/events", async (request, reply) => {
    const userId = owner(request);
    const runId = getId(request);
    const { conversationId } = store.getRun(userId, runId);
    let cursor = z.coerce.number().int().min(0).parse(request.headers["last-event-id"] ?? 0);
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    });
    reply.raw.write(": connected\n\n");
    streams.add(reply.raw);
    let backpressure = false;
    let heartbeat = Date.now();
    const readEvents = () => {
      if (backpressure || reply.raw.destroyed || reply.raw.writableEnded) return;
      if (!store.getSession(request.cookies[sessionCookie.name] ?? "", config.entra?.tenantId) ||
        !collaboration.conversation(userId, conversationId)) {
        reply.raw.write(`data: ${JSON.stringify({ type: "error", message: "Session or conversation access expired.", cancelled: false })}\n\n`);
        reply.raw.end();
        return;
      }
      const events = store.events(runId, cursor);
      for (const entry of events) {
        cursor = entry.seq;
        if (!reply.raw.write(`id: ${entry.seq}\ndata: ${JSON.stringify(entry.event)}\n\n`)) {
          backpressure = true;
          break;
        }
      }
      if (!events.length) {
        const run = store.getRun(userId, runId);
        if (["completed", "failed", "cancelled"].includes(run.status)) {
          reply.raw.end();
          return;
        }
      }
      if (Date.now() - heartbeat > 15_000) {
        reply.raw.write(": heartbeat\n\n");
        heartbeat = Date.now();
      }
    };
    const poll = () => {
      try { readEvents(); }
      catch (error) {
        request.log.warn({ err: error, runId }, "Run event stream failed");
        if (!reply.raw.destroyed) {
          reply.raw.write(`data: ${JSON.stringify({ type: "error", message: "The event stream could not be read. Reload the conversation.", cancelled: false })}\n\n`);
          reply.raw.end();
        }
      }
    };
    reply.raw.on("drain", () => { backpressure = false; });
    const timer = setInterval(poll, 150);
    reply.raw.on("close", () => { clearInterval(timer); streams.delete(reply.raw); });
    poll();
  });

  if (existsSync(config.staticDirectory)) {
    await app.register(staticFiles, {
      root: config.staticDirectory,
      setHeaders: (response, path) => {
        if (path.endsWith("sw.js") || path.endsWith("index.html")) response.header("Cache-Control", "no-cache");
      },
    });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith("/api/") || request.method !== "GET" || !request.headers.accept?.includes("text/html")) {
        return reply.code(404).send({ error: "Not found." });
      }
      return reply.sendFile("index.html");
    });
  }
  app.addHook("preClose", async () => {
    for (const stream of streams) stream.end();
    await connections.close();
    await runs.close();
  });
  app.addHook("onClose", async () => { store.close(); });
  return { app, store, runs };
}
