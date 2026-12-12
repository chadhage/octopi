import { z } from "zod";
import { readinessSchema } from "../shared/contracts.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: { ...(init?.body ? { "Content-Type": "application/json" } : {}), ...init?.headers },
  });
  if (!response.ok) {
    const body: unknown = await response.json();
    const parsed = z.object({ error: z.string(), code: z.string().optional() }).safeParse(body);
    if (response.status === 401) window.dispatchEvent(new Event("octopi:unauthorized"));
    throw new ApiError(response.status, parsed.success ? parsed.data.error : `Request failed (${response.status}).`,
      parsed.success ? parsed.data.code : undefined);
  }
  const body: unknown = response.status === 204 ? undefined : await response.json();
  return schema.parse(body);
}

export function write<T>(path: string, method: "POST" | "PUT" | "DELETE", schema: z.ZodType<T>, body?: unknown) {
  return api(path, schema, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
}

export const idResponse = z.object({ id: z.string() });
export const noContent = z.void();
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code) return `${error.message} (${error.code})`;
  return error instanceof Error ? error.message : "Something went wrong. Please try again.";
}

export async function fetchReadiness() {
  const response = await fetch("/api/ready", { credentials: "same-origin", cache: "no-store" });
  if (response.status !== 200 && response.status !== 503) {
    throw new Error("Readiness is unavailable. Check that the server has been rebuilt and restarted.");
  }
  const value: unknown = await response.json();
  const result = readinessSchema.parse(value);
  if ((response.status === 200) !== (result.status === "ready")) throw new Error("The server returned inconsistent readiness information.");
  return result;
}

export function downloadJson(value: unknown, filename: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url; link.download = filename;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
