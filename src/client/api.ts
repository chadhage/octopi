import { z } from "zod";

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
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
    const parsed = z.object({ error: z.string() }).safeParse(body);
    if (response.status === 401) window.dispatchEvent(new Event("octopi:unauthorized"));
    throw new ApiError(response.status, parsed.success ? parsed.data.error : `Request failed (${response.status}).`);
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
  return error instanceof Error ? error.message : "Something went wrong. Please try again.";
}
