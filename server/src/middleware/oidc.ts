import type { MiddlewareHandler } from "hono";
import { JWKSInvalid, JWTClaimValidationFailed, JWTExpired } from "jose/errors";
import { HttpError } from "../http-error";
import type { AppBindings } from "../hono-types";
import { OidcUpstreamError } from "../oidc/upstream-fetch";
import { verifyOidcToken } from "../oidc/verify";

function toOidcHttpError(error: unknown): HttpError {
  if (error instanceof JWTExpired) {
    return new HttpError(401, "oidc-expired", "Bearer token is expired");
  }

  if (error instanceof JWTClaimValidationFailed) {
    if (error.claim === "aud") {
      return new HttpError(401, "oidc-audience-invalid", "Bearer token audience is invalid");
    }
    if (error.claim === "iss") {
      return new HttpError(401, "oidc-issuer-invalid", "Bearer token issuer is invalid");
    }
    return new HttpError(401, "oidc-claim-invalid", "Bearer token claims are invalid");
  }

  return new HttpError(401, "oidc-invalid", "Invalid bearer token");
}

export function requireOidc(options?: { classifyUnavailable?: boolean }): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    const authorization = c.req.header("authorization") ?? "";
    const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1];

    if (!token) {
      throw new HttpError(401, "oidc-missing", "Missing bearer token");
    }

    try {
      c.set("user", await verifyOidcToken(token));
    } catch (error) {
      const details = error instanceof OidcUpstreamError
        ? error.details
        : error instanceof JWKSInvalid ? { reason: "invalid_json" } : undefined;
      if (details) console.error("[oidc] JWKS upstream request failed", details);
      if (details && options?.classifyUnavailable) {
        const status = details.reason === "timeout" ? 504
          : details.reason === "upstream_status" && "upstreamStatus" in details && details.upstreamStatus === 429 ? 429 : 503;
        throw new HttpError(status, "oidc-verification-unavailable", "Identity verification temporarily unavailable");
      }
      throw toOidcHttpError(error);
    }

    await next();
  };
}
