export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown, options?: ErrorOptions) {
    super(message, options);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Headers were received before the token response body failed. Never serialize this extra
 * diagnostic into HttpError.details, which is part of the browser response contract. */
export class TokenExchangeBodyError extends HttpError {
  constructor(reason: "network" | "timeout" | "invalid_json" | "upstream_status", readonly receivedStatus: number) {
    super(502, "oidc-token-exchange-failed", "OIDC token exchange failed", { reason });
  }
}
