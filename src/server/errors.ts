export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string | undefined;
  constructor(statusCode: number, message: string, code?: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function providerFailure(error: unknown, secrets: string[] = []) {
  const status = error instanceof Error && "status" in error && typeof error.status === "number" ? error.status : undefined;
  const name = error instanceof Error ? error.name : "";
  const missingRuntime = error instanceof Error && /copilot.*(runtime|executable|binary|not found)/i.test(error.message);
  const codes: Record<number, { code: string; hint: string }> = {
    401: { code: "PROVIDER_AUTH_FAILED", hint: "Check this connection's credential." },
    403: { code: "PROVIDER_ACCESS_DENIED", hint: "Check account entitlement and model permissions." },
    404: { code: "MODEL_OR_ENDPOINT_NOT_FOUND", hint: "Check the API base URL and exact model ID." },
    429: { code: "PROVIDER_RATE_LIMITED", hint: "Check the provider's quota and rate limits before trying again." },
  };
  const known = status ? codes[status] : undefined;
  const unsupported = status === 405 || status === 501;
  const timeout = /timeout|abort/i.test(name);
  let message = known?.hint ?? (unsupported ? "This provider does not support this operation." :
    missingRuntime ? "The Copilot runtime could not start. Check the installed runtime and COPILOT_CLI_PATH on the server." :
    timeout ? "The provider request timed out or was cancelled. Check endpoint availability before trying again." :
    "The provider could not complete the request. Check the endpoint, network, model ID, and provider status.");
  for (const secret of secrets) if (secret) message = message.replaceAll(secret, "[redacted]");
  return {
    code: known?.code ?? (unsupported ? "PROVIDER_UNSUPPORTED" : missingRuntime ? "COPILOT_RUNTIME_UNAVAILABLE" :
      timeout ? "PROVIDER_TIMEOUT" : "PROVIDER_REQUEST_FAILED"),
    message,
  };
}
