import { randomUUID } from "node:crypto";
import { Harness } from "../core/harness.ts";
import type { AgentBackend } from "../core/types.ts";
import type { Store } from "./store.ts";
import type { BackendFactory } from "./runs.ts";
import { HttpError, providerFailure } from "./errors.ts";
import { validateEndpoint } from "./config.ts";
import { modelCatalogSchema } from "../shared/contracts.ts";

export class Connections {
  readonly store: Store;
  readonly factory: BackendFactory;
  readonly allowedOrigins: readonly string[];
  readonly active = new Set<string>();
  readonly controllers = new Set<AbortController>();
  readonly pending = new Set<Promise<unknown>>();

  constructor(store: Store, factory: BackendFactory, allowedOrigins: readonly string[]) {
    this.store = store;
    this.factory = factory;
    this.allowedOrigins = allowedOrigins;
  }

  private backend(userId: string, id: string) {
    const provider = this.store.getProvider(userId, id);
    if (!provider.apiKey?.trim()) throw new HttpError(400, "Save this connection's credential before testing it.", "CREDENTIAL_REQUIRED");
    if (provider.protocol !== "copilot") {
      try { validateEndpoint(provider.baseUrl, this.allowedOrigins); }
      catch (error) { throw new HttpError(400, error instanceof Error ? error.message : "The endpoint is not allowed.", "ENDPOINT_NOT_ALLOWED"); }
    }
    try { return { provider, backend: this.factory(provider, userId) }; }
    catch (error) {
      const failure = providerFailure(error, [provider.apiKey]);
      throw new HttpError(error instanceof HttpError ? error.statusCode : 502, failure.message, failure.code);
    }
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    const task = promise.finally(() => { this.pending.delete(task); });
    this.pending.add(task);
    return task;
  }

  models(userId: string, id: string) { return this.track(this.discover(userId, id)); }
  test(userId: string, id: string, model: string) { return this.track(this.verify(userId, id, model)); }

  private async discover(userId: string, id: string) {
    const { provider, backend } = this.backend(userId, id);
    if (!backend.listModels) {
      throw new HttpError(501, "Model discovery is not supported by this backend. Enter an exact model ID manually and use the explicit test message to verify it.", "MODEL_DISCOVERY_UNSUPPORTED");
    }
    const controller = new AbortController();
    this.controllers.add(controller);
    try {
      const models = await backend.listModels(AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]));
      if (models.length > 1_000) throw new Error("The model catalog exceeded 1,000 entries.");
      return modelCatalogSchema.parse({ models });
    } catch (error) {
      const failure = providerFailure(error, provider.apiKey ? [provider.apiKey] : []);
      if (failure.code === "MODEL_OR_ENDPOINT_NOT_FOUND" || failure.code === "PROVIDER_UNSUPPORTED") {
        throw new HttpError(501, "This endpoint does not expose a compatible model catalog. Enter a model ID manually and verify it with a test message.", "MODEL_DISCOVERY_UNSUPPORTED");
      }
      throw new HttpError(502, failure.message, failure.code);
    } finally { this.controllers.delete(controller); }
  }

  private async verify(userId: string, id: string, model: string) {
    const key = `${userId}:${id}`;
    if (this.active.has(key)) throw new HttpError(409, "A connection test is already running.");
    const provider = this.store.getProvider(userId, id);
    const revision = this.store.providerRevision(userId, id);
    const controller = new AbortController();
    this.controllers.add(controller);
    this.active.add(key);
    try {
      const { backend } = this.backend(userId, id);
      await this.testReply(backend, model, controller);
      const check = {
        model, status: "verified" as const, checkedAt: Date.now(), code: null,
        message: "The selected model returned a non-empty test response. Tools were disabled.",
      };
      this.store.saveConnectionCheck(userId, id, revision, check);
      return check;
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 409) throw error;
      const failure = error instanceof HttpError ? { code: error.code ?? "CONNECTION_TEST_FAILED", message: error.message } :
        providerFailure(error, provider.apiKey ? [provider.apiKey] : []);
      this.store.saveConnectionCheck(userId, id, revision, {
        model, status: "failed", checkedAt: Date.now(), ...failure,
      });
      throw new HttpError(error instanceof HttpError ? error.statusCode : 502, failure.message, failure.code);
    } finally { this.active.delete(key); this.controllers.delete(controller); }
  }

  private async testReply(backend: AgentBackend, model: string, controller: AbortController) {
    let outputLength = 0;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
    const result = await new Harness({ backend }).run({
      sessionId: randomUUID(),
      agent: {
        name: "Connection verification", description: "", model, enabledTools: [], maxSteps: 1,
        instructions: "This is a user-authorized connection check. Respond briefly. Do not call tools.",
      },
      input: "Reply with a short acknowledgment.",
      signal,
      onEvent: (event) => {
        if (event.type === "delta") outputLength += event.text.length;
        if (outputLength > 1_024) controller.abort(new Error("The test response exceeded its output limit."));
      },
    });
    signal.throwIfAborted();
    if (!result.text.trim()) throw new Error("The selected model returned no text; it could not be verified.");
  }

  async close() {
    for (const controller of this.controllers) controller.abort(new Error("Server is shutting down."));
    await Promise.allSettled([...this.pending]);
  }
}
