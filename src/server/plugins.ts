import { randomUUID } from "node:crypto";
import { z } from "zod";
import { mcpToolName, mcpToolPrefix } from "../core/mcp.ts";
import { maxPluginBytes, pluginInstructions, pluginManifestSchema } from "../shared/plugins.ts";
import type { PluginLaunch, PluginManifest } from "../shared/plugins.ts";
import { validateEndpoint } from "./config.ts";
import { HttpError } from "./errors.ts";
import type { Store } from "./store.ts";

const rowSchema = z.object({ id: z.string().uuid(), manifest: z.string() });
const connectionRow = z.object({ key: z.string(), id: z.string() });

export class Plugins {
  private readonly store: Store;
  private readonly origins: readonly string[];
  private readonly tools: ReadonlySet<string>;

  constructor(store: Store, origins: readonly string[], tools: ReadonlySet<string>) {
    this.store = store;
    this.origins = origins;
    this.tools = tools;
  }

  list(userId: string) {
    return this.store.db.prepare("SELECT id,manifest FROM plugin_installations WHERE user_id=? ORDER BY rowid")
      .all(userId).map((item) => this.decode(item));
  }

  get(userId: string, id: string) {
    const row = this.store.db.prepare("SELECT id,manifest FROM plugin_installations WHERE user_id=? AND id=?").get(userId, id);
    if (!row) throw new HttpError(404, "Plugin installation not found.");
    return this.decode(row);
  }

  private decode(item: unknown) {
    const row = rowSchema.parse(item);
    return { id: row.id, manifest: pluginManifestSchema.parse(JSON.parse(row.manifest)) };
  }

  private connections(id: string) {
    return this.store.db.prepare(`SELECT connection_key AS key,resource_id AS id FROM plugin_connections
      WHERE installation_id=?`).all(id).map((item) => connectionRow.parse(item));
  }

  install(userId: string, manifest: PluginManifest) {
    const json = JSON.stringify(manifest);
    if (Buffer.byteLength(json) > maxPluginBytes) throw new HttpError(413, "Plugin exceeds the 128 KiB package limit.");
    for (const connection of manifest.connections) {
      try { validateEndpoint(connection.url, this.origins); }
      catch { throw new HttpError(400, `The endpoint for ${connection.name} is not permitted by this server.`); }
    }
    const unavailable = manifest.tools.find((name) => !this.tools.has(name));
    if (unavailable) throw new HttpError(400, `Server tool is not configured: ${unavailable}.`);
    return this.store.transaction(() => {
      if (this.store.db.prepare("SELECT 1 FROM plugin_installations WHERE user_id=? AND package_id=?").get(userId, manifest.id)) {
        throw new HttpError(409, "This plugin is already installed. Remove it before installing a different version.");
      }
      if (this.store.db.prepare(`SELECT 1 FROM plugin_installations WHERE user_id=? LIMIT 1 OFFSET 15`).get(userId)) {
        throw new HttpError(409, "At most 16 plugins may be installed per account.");
      }
      const id = randomUUID();
      this.store.db.prepare("INSERT INTO plugin_installations(id,user_id,package_id,manifest) VALUES (?,?,?,?)")
        .run(id, userId, manifest.id, json);
      for (const connection of manifest.connections) {
        const resource = this.store.saveMcp(userId, { name: connection.name, url: connection.url });
        this.store.db.prepare("INSERT INTO plugin_connections VALUES (?,?,?)").run(id, connection.id, resource);
      }
      return id;
    });
  }

  start(userId: string, id: string, input: PluginLaunch) {
    const { manifest } = this.get(userId, id);
    const provider = this.store.getProvider(userId, input.providerId);
    const agent = input.kind === "agent" ? manifest.agents.find((item) => item.id === input.capabilityId) : undefined;
    const capability = input.kind === "agent" ? agent : manifest.skills.find((item) => item.id === input.capabilityId);
    if (!capability) throw new HttpError(404, "Plugin capability not found.");
    const skills = agent ? manifest.skills.filter((skill) => agent.skills.includes(skill.id)) : [];
    const connections = new Map(this.connections(id).map((row) => [row.key, row.id]));
    const enabledTools = [...new Set([...manifest.tools, ...manifest.connections.flatMap((connection) => {
      const resource = connections.get(connection.id);
      if (!resource) throw new HttpError(409, "A plugin connection is missing. Remove and reinstall the plugin.");
      return connection.tools.map((tool) => mcpToolName(resource, tool));
    })])];
    return this.store.createPluginConversation(userId, id, {
      name: capability.name, description: manifest.description, providerId: provider.id, model: provider.defaultModel,
      instructions: pluginInstructions(capability.instructions, skills), enabledTools, maxSteps: 8,
    });
  }

  remove(userId: string, id: string) {
    this.store.transaction(() => {
      this.get(userId, id);
      const connections = this.connections(id);
      const affected = this.store.db.prepare(`UPDATE conversations SET plugin_removed=1, revision=revision+1
        WHERE user_id=? AND plugin_removed=0 AND (plugin_installation_id=? OR EXISTS (
          SELECT 1 FROM json_each(conversations.agent_json,'$.enabledTools') AS tool
          JOIN json_each(?) AS prefix ON substr(tool.value,1,length(prefix.value))=prefix.value
        ))`);
      affected.run(userId, id, JSON.stringify(connections.map(({ id }) => mcpToolPrefix(id))));
      this.store.db.prepare("DELETE FROM plugin_installations WHERE user_id=? AND id=?").run(userId, id);
      for (const connection of connections) this.store.deleteMcp(userId, connection.id);
    });
  }
}
