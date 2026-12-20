import { randomUUID } from "node:crypto";
import type { Principal } from "./auth.ts";
import { HttpError } from "./auth.ts";
import { owner } from "./db.ts";
import type { Database, Sql } from "./db.ts";
import type { PlatformAgent } from "./contracts.ts";
import type { Message, ToolCall } from "../core/types.ts";

export interface Conversation {
  id: string; agent: PlatformAgent; title: string; createdAt: string; updatedAt: string;
}
export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export interface Run {
  id: string; conversationId: string; requestId: string; status: RunStatus;
  error: string | null; createdAt: string; updatedAt: string;
}
export interface Approval { id: string; call: ToolCall; expiresAt: string }
export interface DurableEvent { id: number; type: string; data: unknown; createdAt: string }
export interface Claim {
  id: string; conversationId: string; input: string; agent: PlatformAgent; messages: Message[];
  leaseToken: string;
}
const conversationColumns = `id,agent,title,created_at::text AS "createdAt",updated_at::text AS "updatedAt"`;
const runColumns = `r.id,r.conversation_id AS "conversationId",r.request_id AS "requestId",r.status,r.error,
 r.created_at::text AS "createdAt",r.updated_at::text AS "updatedAt"`;

export function recoverHistory(messages: Message[]): Message[] {
  const recovered: Message[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "tool") continue;
    recovered.push(message);
    if (message.role !== "assistant") continue;
    const results = new Map<string, Extract<Message, { role: "tool" }>>();
    while (messages[index + 1]?.role === "tool") {
      const result = messages[++index]!;
      if (result.role === "tool") results.set(result.toolCallId, result);
    }
    for (const call of message.toolCalls ?? []) {
      recovered.push(results.get(call.id) ?? {
        role: "tool", toolCallId: call.id, isError: true,
        content: "Interrupted before a durable tool result was recorded. Execution was not retried.",
      });
    }
  }
  return recovered;
}

export class ExecutionStore {
  readonly db: Database;
  constructor(db: Database) { this.db = db; }
  async list(principal: Principal): Promise<Conversation[]> {
    return (await this.db.query<Conversation>(`SELECT ${conversationColumns} FROM platform_conversations
      WHERE issuer=$1 AND subject=$2 ORDER BY updated_at DESC LIMIT 200`, owner(principal))).rows;
  }
  async create(principal: Principal, agent: PlatformAgent): Promise<Conversation> {
    return (await this.db.query<Conversation>(`INSERT INTO platform_conversations(id,issuer,subject,agent,title)
      VALUES($1,$2,$3,$4,$5) RETURNING ${conversationColumns}`,
    [randomUUID(), ...owner(principal), JSON.stringify(agent), agent.name])).rows[0]!;
  }
  async detail(principal: Principal, id: string) {
    const conversation = (await this.db.query<Conversation & { messages: Message[]; activeRun: Run | null }>(
      `SELECT ${conversationColumns},messages,
        (SELECT row_to_json(active) FROM (SELECT ${runColumns} FROM platform_runs r
          WHERE r.conversation_id=c.id AND r.status IN ('queued','running')) active) AS "activeRun"
        FROM platform_conversations c WHERE id=$1 AND issuer=$2 AND subject=$3`,
      [id, ...owner(principal)])).rows[0];
    if (!conversation) throw new HttpError(404, "Conversation not found");
    const { messages, activeRun, ...dto } = conversation;
    return { conversation: dto, messages: recoverHistory(messages), activeRun,
      approvals: activeRun ? await this.approvals(activeRun.id) : [] };
  }
  async turn(principal: Principal, conversationId: string, input: string, requestId: string): Promise<Run> {
    return this.db.transaction(async (sql) => {
      const conversation = await sql.query(`SELECT id FROM platform_conversations
        WHERE id=$1 AND issuer=$2 AND subject=$3 FOR UPDATE`, [conversationId, ...owner(principal)]);
      if (!conversation.rows[0]) throw new HttpError(404, "Conversation not found");
      const previous = (await sql.query<Run & { input: string }>(`SELECT ${runColumns},r.input FROM platform_runs r
        WHERE r.conversation_id=$1 AND r.request_id=$2`, [conversationId, requestId])).rows[0];
      if (previous) {
        if (previous.input !== input) throw new HttpError(409, "requestId was already used with a different input");
        const { input: _input, ...run } = previous;
        return run;
      }
      const active = await sql.query(`SELECT id FROM platform_runs WHERE conversation_id=$1
        AND status IN ('queued','running')`, [conversationId]);
      if (active.rows.length) throw new HttpError(409, "A turn is already active");
      const id = randomUUID();
      await sql.query(`INSERT INTO platform_runs(id,conversation_id,request_id,input) VALUES($1,$2,$3,$4)`,
        [id, conversationId, requestId, input]);
      await sql.query(`INSERT INTO platform_commands(run_id) VALUES($1)`, [id]);
      await this.event(sql, id, "status", { status: "queued" });
      return (await sql.query<Run>(`SELECT ${runColumns} FROM platform_runs r WHERE r.id=$1`, [id])).rows[0]!;
    });
  }
  async run(principal: Principal, id: string): Promise<Run> {
    const run = (await this.db.query<Run>(`SELECT ${runColumns} FROM platform_runs r
      JOIN platform_conversations c ON c.id=r.conversation_id WHERE r.id=$1 AND c.issuer=$2 AND c.subject=$3`,
    [id, ...owner(principal)])).rows[0];
    if (!run) throw new HttpError(404, "Run not found");
    return run;
  }
  async approvals(runId: string): Promise<Approval[]> {
    return (await this.db.query<Approval>(`SELECT id,call,expires_at::text AS "expiresAt" FROM platform_approvals
      WHERE run_id=$1 AND approved IS NULL AND expires_at>now() ORDER BY created_at`, [runId])).rows;
  }
  async approve(principal: Principal, runId: string, approvalId: string, approved: boolean): Promise<void> {
    await this.run(principal, runId);
    const result = await this.db.query(`UPDATE platform_approvals a SET approved=$3 FROM platform_runs r
      WHERE a.id=$1 AND a.run_id=$2 AND r.id=a.run_id AND r.status='running' AND r.lease_until>now()
      AND a.approved IS NULL AND a.expires_at>now() RETURNING a.id`, [approvalId, runId, approved]);
    if (!result.rows.length) throw new HttpError(409, "Approval expired or already resolved");
  }
  async cancel(principal: Principal, id: string): Promise<Run> {
    await this.run(principal, id);
    await this.db.transaction(async (sql) => {
      const result = await sql.query<{ status: RunStatus }>(`UPDATE platform_runs SET cancel_requested=true,
        status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END, updated_at=now()
        WHERE id=$1 AND status IN ('queued','running') RETURNING status`, [id]);
      if (result.rows[0]) await this.event(sql, id, "status", { status: result.rows[0].status, cancelRequested: true });
    });
    return this.run(principal, id);
  }
  async events(id: string, after: number): Promise<DurableEvent[]> {
    return (await this.db.query<DurableEvent>(`SELECT id::float8 AS id,type,data,created_at::text AS "createdAt"
      FROM platform_events WHERE run_id=$1 AND id>$2 ORDER BY id LIMIT 200`, [id, after])).rows;
  }
  private async event(sql: Sql, runId: string, type: string, data: unknown): Promise<void> {
    await sql.query(`INSERT INTO platform_events(run_id,type,data) VALUES($1,$2,$3)`, [runId, type, JSON.stringify(data)]);
  }
  async reap(): Promise<void> {
    await this.db.transaction(async (sql) => {
      const expired = await sql.query<{ id: string; conversation_id: string; checkpoint: Message[] | null; status: RunStatus }>(
        `UPDATE platform_runs SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END,
        error='interrupted',updated_at=now(),lease_token=NULL WHERE status='running'
        AND (lease_until<now() OR deadline<now()) RETURNING id,conversation_id,checkpoint,status`);
      for (const run of expired.rows) {
        if (run.checkpoint) await sql.query(`UPDATE platform_conversations SET messages=$2,updated_at=now()
          WHERE id=$1`, [run.conversation_id, JSON.stringify(recoverHistory(run.checkpoint))]);
        await this.event(sql, run.id, "status", { status: run.status, error: "interrupted" });
      }
    });
  }
  async claim(): Promise<Claim | undefined> {
    return this.db.transaction(async (sql) => {
      const command = (await sql.query<{ run_id: string }>(`SELECT q.run_id FROM platform_commands q
        JOIN platform_runs r ON r.id=q.run_id WHERE q.claimed_at IS NULL AND r.status='queued'
        ORDER BY q.id FOR UPDATE OF q,r SKIP LOCKED LIMIT 1`)).rows[0];
      if (!command) return undefined;
      const leaseToken = randomUUID();
      await sql.query(`UPDATE platform_commands SET claimed_at=now() WHERE run_id=$1`, [command.run_id]);
      const claim = (await sql.query<Omit<Claim, "leaseToken">>(`UPDATE platform_runs r SET status='running',
        started_at=now(),deadline=now()+interval '10 minutes',lease_token=$2,
        lease_until=now()+interval '30 seconds',updated_at=now() FROM platform_conversations c
        WHERE r.id=$1 AND c.id=r.conversation_id AND r.status='queued'
        RETURNING r.id,r.conversation_id AS "conversationId",r.input,c.agent,c.messages`, [command.run_id, leaseToken])).rows[0];
      if (!claim) return undefined;
      await this.event(sql, claim.id, "status", { status: "running" });
      return { ...claim, messages: recoverHistory(claim.messages), leaseToken };
    });
  }
  async heartbeat(claim: Claim): Promise<boolean> {
    const result = await this.db.query(`UPDATE platform_runs SET lease_until=now()+interval '30 seconds'
      WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_until>now()
      AND deadline>now() AND NOT cancel_requested RETURNING id`, [claim.id, claim.leaseToken]);
    return result.rows.length === 1;
  }
  async fenced<T>(claim: Claim, work: (sql: Sql) => Promise<T>): Promise<T> {
    return this.db.transaction(async (sql) => {
      const locked = await sql.query(`SELECT id FROM platform_runs WHERE id=$1 AND lease_token=$2
        AND status='running' AND lease_until>now() AND deadline>now() AND NOT cancel_requested FOR UPDATE`,
      [claim.id, claim.leaseToken]);
      if (!locked.rows.length) throw new Error("Run lease lost or cancelled");
      return work(sql);
    });
  }
  async checkpoint(claim: Claim, messages: Message[]): Promise<void> {
    await this.fenced(claim, async (sql) => {
      await sql.query(`UPDATE platform_runs SET checkpoint=$2,updated_at=now() WHERE id=$1`,
        [claim.id, JSON.stringify(messages)]);
      await sql.query(`UPDATE platform_conversations SET messages=$2,updated_at=now() WHERE id=$1`,
        [claim.conversationId, JSON.stringify(messages)]);
    });
  }
  async emit(claim: Claim, type: string, data: unknown): Promise<void> {
    await this.fenced(claim, (sql) => this.event(sql, claim.id, type, data));
  }
  async requestApproval(claim: Claim, call: ToolCall): Promise<Approval> {
    return this.fenced(claim, async (sql) => {
      const approval = (await sql.query<Approval>(`INSERT INTO platform_approvals(id,run_id,call)
        VALUES($1,$2,$3) RETURNING id,call,expires_at::text AS "expiresAt"`,
      [randomUUID(), claim.id, JSON.stringify(call)])).rows[0]!;
      await this.event(sql, claim.id, "approval", approval);
      return approval;
    });
  }
  async decision(claim: Claim, approvalId: string): Promise<boolean | null> {
    return this.fenced(claim, async (sql) => {
      const row = (await sql.query<{ approved: boolean | null; expired: boolean }>(
        `SELECT approved,expires_at<=now() AS expired FROM platform_approvals WHERE id=$1 AND run_id=$2`,
        [approvalId, claim.id])).rows[0];
      return !row || row.expired ? false : row.approved;
    });
  }
  async finish(claim: Claim, status: "completed" | "failed" | "cancelled", error: string | null = null): Promise<void> {
    await this.db.transaction(async (sql) => {
      const row = (await sql.query<{ status: RunStatus; error: string | null }>(`UPDATE platform_runs SET
        status=CASE WHEN cancel_requested THEN 'cancelled' WHEN deadline<=now() THEN 'failed' ELSE $3 END,
        error=CASE WHEN deadline<=now() THEN 'interrupted' ELSE $4 END,updated_at=now(),lease_token=NULL
        WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_until>now() RETURNING status,error`,
      [claim.id, claim.leaseToken, status, error])).rows[0];
      if (row) await this.event(sql, claim.id, "status", { status: row.status, error: row.error });
    });
  }
}
