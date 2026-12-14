import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  agentSchema, collaborationRulesSchema, memberViewSchema, sharedAgentSummarySchema, sharedAgentViewSchema,
  workspaceInputSchema, workspaceRoleSchema,
} from "../shared/contracts.ts";
import type { AgentView } from "../shared/contracts.ts";
import { defaultCollaborationConfig } from "./config.ts";
import type { ServerConfig } from "./config.ts";
import { HttpError } from "./errors.ts";
import type { Store } from "./store.ts";

export const entraRoles = {
  user: "Octopi.User", collaborate: "Octopi.Collaborate",
  moderate: "Octopi.Moderator", editAgents: "Octopi.AgentEditor",
} as const;

const workspaceRow = z.object({
  id: z.string(), ownerId: z.string(), name: z.string(), rules: z.string(), role: workspaceRoleSchema.nullable(),
});
type WorkspaceRow = z.infer<typeof workspaceRow>;
const conversationAccessRow = z.object({
  ownerId: z.string(), workspaceId: z.string().nullable(), shared: z.number(), revision: z.number(),
  memberModeration: z.number().nullable(), member: z.number(), queued: z.number(),
  collaborativeHistory: z.number(), published: z.number(),
  pluginRemoved: z.number(), personalPlugin: z.number(),
});
const agentRow = z.object({ id: z.string(), definition: z.string() });
const idRow = z.object({ id: z.string() });

export class Collaboration {
  private readonly policy;
  private readonly store: Store;
  private readonly tenantId: string | undefined;

  constructor(store: Store, tenantId?: string, policy?: ServerConfig["collaboration"]) {
    this.store = store;
    this.tenantId = tenantId;
    this.policy = policy ?? defaultCollaborationConfig;
  }

  private get db() { return this.store.db; }

  hasRole(userId: string, role: string) {
    if (!this.tenantId) return true;
    const row = this.db.prepare("SELECT roles FROM entra_identities WHERE tenant_id=? AND user_id=?")
      .get(this.tenantId, userId);
    if (!row) return false;
    const roles = z.array(z.string()).parse(JSON.parse(z.string().parse(row.roles)));
    return roles.includes(entraRoles.user) && roles.includes(role);
  }

  options(userId: string) {
    const canCollaborate = this.hasRole(userId, entraRoles.collaborate);
    const shared = canCollaborate && this.policy.scopes.includes("shared");
    return {
      shared, workspaces: canCollaborate && this.policy.scopes.includes("workspace"),
      memberModeration: this.policy.memberModeration, memberAgentEditing: this.policy.memberAgentEditing,
      defaultScope: shared ? this.policy.defaultScope : "private" as const,
    };
  }

  requireScope(userId: string, scope: "shared" | "workspace") {
    const options = this.options(userId);
    if (!(scope === "shared" ? options.shared : options.workspaces)) {
      throw new HttpError(403, "Your collaboration policy does not allow this action.");
    }
  }

  validateRules(rules: z.infer<typeof collaborationRulesSchema>) {
    if ((rules.memberModeration && !this.policy.memberModeration) ||
      (rules.memberAgentEditing && !this.policy.memberAgentEditing)) {
      throw new HttpError(403, "Server policy does not allow this delegation.");
    }
  }

  private workspaceRow(userId: string, workspaceId: string): WorkspaceRow | undefined {
    const row = this.db.prepare(`SELECT w.id,w.owner_id AS ownerId,w.name,w.rules,m.role
      FROM workspaces w LEFT JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=?
      WHERE w.id=?`).get(userId, workspaceId);
    return row ? workspaceRow.parse(row) : undefined;
  }

  private workspace(userId: string, id: string) {
    const row = this.workspaceRow(userId, id);
    if (!row || (row.ownerId !== userId && (!row.role || !this.options(userId).workspaces))) {
      throw new HttpError(404, "Workspace not found.");
    }
    return row;
  }

  private ownedWorkspace(userId: string, id: string) {
    const row = this.workspace(userId, id);
    if (row.ownerId !== userId) throw new HttpError(403, "Only the workspace owner can do this.");
    return row;
  }

  private workspaceView(userId: string, row: WorkspaceRow) {
    const rules = collaborationRulesSchema.parse(JSON.parse(row.rules));
    const owner = row.ownerId === userId;
    const canEditAgents = this.options(userId).workspaces && (owner || (row.role === "editor" &&
      this.policy.memberAgentEditing && (rules.memberAgentEditing ?? this.policy.defaultMemberAgentEditing) &&
      this.hasRole(userId, entraRoles.editAgents)));
    return { id: row.id, name: row.name, rules, owner, canEditAgents };
  }

  listWorkspaces(userId: string) {
    const rows = this.db.prepare(`SELECT w.id,w.owner_id AS ownerId,w.name,w.rules,m.role
      FROM workspaces w LEFT JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=?
      WHERE w.owner_id=? OR (?=1 AND m.user_id IS NOT NULL) ORDER BY w.name,w.id`)
      .all(userId, userId, Number(this.options(userId).workspaces));
    return rows.map((row) => this.workspaceView(userId, workspaceRow.parse(row)));
  }

  workspaceDetail(userId: string, id: string) {
    const workspace = this.workspaceView(userId, this.workspace(userId, id));
    const view = workspace.canEditAgents ? sharedAgentViewSchema : sharedAgentSummarySchema;
    const agents = this.db.prepare("SELECT id,definition FROM workspace_agents WHERE workspace_id=? ORDER BY rowid")
      .all(id).map((item) => {
        const agent = agentRow.parse(item);
        return view.parse({ ...JSON.parse(agent.definition), id: agent.id });
      });
    const members = this.db.prepare(`SELECT u.id,u.username,m.role FROM workspace_members m
      JOIN users u ON u.id=m.user_id WHERE m.workspace_id=? ORDER BY u.username`).all(id);
    return { workspace, agents, members: members.map((item) => memberViewSchema.parse(item)) };
  }

  saveWorkspace(userId: string, input: z.infer<typeof workspaceInputSchema>, id?: string) {
    this.requireScope(userId, "workspace");
    this.validateRules(input.rules);
    if (id) {
      this.ownedWorkspace(userId, id);
      this.store.transaction(() => {
        this.db.prepare("UPDATE workspaces SET name=?,rules=? WHERE id=?").run(input.name, JSON.stringify(input.rules), id);
        this.db.prepare("UPDATE conversations SET revision=revision+1 WHERE workspace_id=?").run(id);
      });
      return id;
    }
    const created = randomUUID();
    this.db.prepare("INSERT INTO workspaces VALUES (?,?,?,?)").run(created, userId, input.name, JSON.stringify(input.rules));
    return created;
  }

  private lookupMember(ownerId: string, username: string) {
    const row = this.db.prepare(`SELECT u.id FROM users u LEFT JOIN entra_identities e ON e.user_id=u.id
      WHERE u.username=? AND e.tenant_id IS ?`).get(username, this.tenantId ?? null);
    if (!row) throw new HttpError(404, "This Octopi account was not found. The person must sign in first in Entra mode.");
    const { id } = idRow.parse(row);
    if (id === ownerId) throw new HttpError(400, "The owner is already a member.");
    if (!this.hasRole(id, entraRoles.collaborate)) throw new HttpError(403, "The account is not allowed to collaborate.");
    return id;
  }

  setWorkspaceMember(userId: string, workspaceId: string, username: string, role: z.infer<typeof workspaceRoleSchema>) {
    this.requireScope(userId, "workspace");
    this.ownedWorkspace(userId, workspaceId);
    const id = this.lookupMember(userId, username);
    this.db.prepare(`INSERT INTO workspace_members VALUES (?,?,?)
      ON CONFLICT(workspace_id,user_id) DO UPDATE SET role=excluded.role`).run(workspaceId, id, role);
  }

  removeWorkspaceMember(userId: string, workspaceId: string, memberId: string) {
    this.ownedWorkspace(userId, workspaceId);
    this.db.prepare("DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?").run(workspaceId, memberId);
  }

  publishAgent(userId: string, workspaceId: string, sourceAgentId: string) {
    this.requireScope(userId, "workspace");
    this.ownedWorkspace(userId, workspaceId);
    const agent = this.store.getAgent(userId, sourceAgentId);
    const id = randomUUID();
    this.db.prepare("INSERT INTO workspace_agents VALUES (?,?,?,?)")
      .run(id, workspaceId, agent.providerId, JSON.stringify(agentSchema.parse(agent)));
    return id;
  }

  editWorkspaceAgent(userId: string, workspaceId: string, id: string, changes: Pick<AgentView, "name" | "description" | "instructions">) {
    const workspace = this.workspace(userId, workspaceId);
    if (!this.workspaceView(userId, workspace).canEditAgents) throw new HttpError(403, "You cannot edit workspace agents.");
    const agent = this.workspaceAgent(workspaceId, id);
    this.db.prepare("UPDATE workspace_agents SET definition=? WHERE id=?")
      .run(JSON.stringify(agentSchema.parse({ ...agent, ...changes })), id);
  }

  unpublishAgent(userId: string, workspaceId: string, id: string) {
    this.ownedWorkspace(userId, workspaceId);
    this.workspaceAgent(workspaceId, id);
    this.store.transaction(() => {
      this.db.prepare("DELETE FROM workspace_agents WHERE id=?").run(id);
      this.db.prepare("UPDATE conversations SET revision=revision+1 WHERE workspace_id=? AND agent_id=?").run(workspaceId, id);
    });
  }

  teamAgent(userId: string, workspaceId: string, id: string) {
    this.requireScope(userId, "workspace");
    const workspace = this.workspace(userId, workspaceId);
    this.requireScope(workspace.ownerId, "workspace");
    return { ownerId: workspace.ownerId, agent: this.workspaceAgent(workspaceId, id) };
  }

  private workspaceAgent(workspaceId: string, id: string): AgentView {
    const row = this.db.prepare("SELECT id,definition FROM workspace_agents WHERE id=? AND workspace_id=?").get(id, workspaceId);
    if (!row) throw new HttpError(404, "Workspace agent not found.");
    return { ...agentSchema.parse(JSON.parse(agentRow.parse(row).definition)), id };
  }

  conversation(userId: string, id: string) {
    const row = this.db.prepare(`SELECT c.user_id AS ownerId,c.workspace_id AS workspaceId,c.shared,c.revision,
      c.member_moderation AS memberModeration,
      c.collaborative_history AS collaborativeHistory,
      c.plugin_removed AS pluginRemoved,c.plugin_installation_id IS NOT NULL AS personalPlugin,
      EXISTS(SELECT 1 FROM workspace_agents a WHERE a.workspace_id=c.workspace_id AND a.id=c.agent_id) AS published,
      EXISTS(SELECT 1 FROM conversation_members m WHERE m.user_id=? AND m.conversation_id=c.id) AS member,
      (SELECT COUNT(*) FROM runs r WHERE r.conversation_id=c.id AND r.status='queued') AS queued
      FROM conversations c WHERE c.id=?`).get(userId, id);
    if (!row) return undefined;
    const entry = conversationAccessRow.parse(row);
    const workspace = entry.workspaceId ? this.workspaceRow(userId, entry.workspaceId) : undefined;
    const scope = entry.workspaceId ? "workspace" : entry.shared ? "shared" : "private";
    const owner = entry.ownerId === userId;
    const options = this.options(userId);
    if (!owner && !(scope === "workspace" ? options.workspaces && workspace?.role : scope === "shared" && options.shared && entry.member)) {
      return undefined;
    }
    const rules = workspace && collaborationRulesSchema.parse(JSON.parse(workspace.rules));
    const memberModeration = entry.memberModeration === null ? undefined : !!entry.memberModeration;
    const canModerate = owner || (this.policy.memberModeration &&
      (memberModeration ?? rules?.memberModeration ?? this.policy.defaultMemberModeration) &&
      this.hasRole(userId, entraRoles.moderate));
    return { ...entry, scope, owner, memberModeration, canModerate,
      personalPlugin: !!entry.personalPlugin, pluginRemoved: !!entry.pluginRemoved,
      readOnly: !!entry.pluginRemoved || (scope === "workspace" && !entry.published) } as const;
  }

  requireConversation(userId: string, id: string) {
    const entry = this.conversation(userId, id);
    if (!entry) throw new HttpError(404, "Conversation not found.");
    return entry;
  }

  requireWritable(userId: string, id: string) {
    const access = this.requireConversation(userId, id);
    if (access.readOnly) throw new HttpError(409, `This conversation is read-only because ${
      access.pluginRemoved ? "a plugin was removed" : "the team agent was unpublished"}.`);
    return access;
  }

  private ownedConversation(userId: string, id: string) {
    const access = this.requireConversation(userId, id);
    if (!access.owner) throw new HttpError(403, "Only the conversation owner can do this.");
    return access;
  }

  setConversationSharing(userId: string, id: string, shared: boolean, memberModeration?: boolean) {
    const access = this.ownedConversation(userId, id);
    if (shared && access.personalPlugin) throw new HttpError(409, "Plugin conversations are personal.");
    if (access.scope === "workspace" && !shared) throw new HttpError(409, "Workspace conversations cannot be made private.");
    if (shared) this.requireScope(userId, access.scope === "workspace" ? "workspace" : "shared");
    this.validateRules({ memberModeration });
    this.store.transaction(() => {
      if (shared !== (access.scope !== "private") && this.db.prepare(`SELECT 1 FROM runs WHERE conversation_id=?
        AND status IN ('queued','running','awaiting-approval')`).get(id)) {
        throw new HttpError(409, "Wait for pending turns to finish before changing the conversation scope.");
      }
      this.db.prepare(`UPDATE conversations SET shared=?,member_moderation=?,revision=revision+1,
        collaborative_history=MAX(collaborative_history,?) WHERE id=?`)
        .run(Number(shared && access.scope !== "workspace"), memberModeration === undefined ? null : Number(memberModeration),
          Number(shared), id);
      if (!shared) this.db.prepare("DELETE FROM conversation_members WHERE conversation_id=?").run(id);
    });
  }

  conversationMembers(userId: string, id: string) {
    this.ownedConversation(userId, id);
    return this.db.prepare(`SELECT u.id,u.username,'member' AS role FROM conversation_members m
      JOIN users u ON u.id=m.user_id WHERE m.conversation_id=? ORDER BY u.username`).all(id)
      .map((row) => memberViewSchema.parse(row));
  }

  addConversationMember(userId: string, conversationId: string, username: string) {
    this.requireScope(userId, "shared");
    if (this.ownedConversation(userId, conversationId).scope !== "shared") {
      throw new HttpError(409, "Enable sharing before adding conversation members.");
    }
    this.db.prepare("INSERT INTO conversation_members VALUES (?,?) ON CONFLICT DO NOTHING")
      .run(conversationId, this.lookupMember(userId, username));
  }

  removeConversationMember(userId: string, conversationId: string, memberId: string) {
    this.ownedConversation(userId, conversationId);
    this.db.prepare("DELETE FROM conversation_members WHERE conversation_id=? AND user_id=?").run(conversationId, memberId);
  }
}
