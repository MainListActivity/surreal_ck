export const DEFAULT_OIDC_UPSTREAM_TIMEOUT_MS = 15_000;

// 使用 Bun 和 Node 定时器共同支持的毫秒范围。
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

function isValidTimeoutMs(value: number | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_TIMER_DELAY_MS;
}

export function resolveOidcUpstreamTimeoutMs(envTimeoutMs?: number, overrideMs?: number): number {
  if (isValidTimeoutMs(overrideMs)) return overrideMs;
  if (isValidTimeoutMs(envTimeoutMs)) return envTimeoutMs;
  return DEFAULT_OIDC_UPSTREAM_TIMEOUT_MS;
}

/** 与授权码代理使用相同的脱敏失败原因。 */
export type OidcUpstreamFailureDetails =
  | { reason: "timeout" | "network" | "invalid_json" }
  | { reason: "upstream_status"; upstreamStatus: number };

export class OidcUpstreamError extends Error {
  constructor(readonly details?: OidcUpstreamFailureDetails) {
    super("OIDC upstream request failed");
    this.name = "OidcUpstreamError";
  }
}

const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "ConnectionTimeout",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ConnectionRefused",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

function readErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function classifyTransportError(error: unknown, signal: AbortSignal): "timeout" | "network" | undefined {
  if (signal.aborted) return "timeout";
  if (!(error instanceof Error)) return undefined;
  if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";

  // Bun 可直接设置 code，undici 则通常通过 cause.code 提供传输错误码。
  const codes = [readErrorCode(error), readErrorCode(error.cause)];
  if (codes.some((code) => code !== undefined && TIMEOUT_CODES.has(code))) return "timeout";
  if (codes.some((code) => code !== undefined && NETWORK_CODES.has(code))) return "network";
  return undefined;
}

export async function runOidcUpstreamTransport<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    signal.throwIfAborted();
    const result = await operation();
    signal.throwIfAborted();
    return result;
  } catch (error) {
    const reason = classifyTransportError(error, signal);
    throw new OidcUpstreamError(reason === undefined ? undefined : { reason });
  }
}

export function oidcUpstreamStatusFailure(response: Response): OidcUpstreamFailureDetails {
  void response.body?.cancel().catch(() => undefined);
  return { reason: "upstream_status", upstreamStatus: response.status };
}

export function parseOidcUpstreamJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new OidcUpstreamError({ reason: "invalid_json" });
  }
}
