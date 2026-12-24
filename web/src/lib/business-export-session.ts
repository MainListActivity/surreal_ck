import { decodeJwtPayload } from "./switch-workspace";

const MIN_REMAINING_MS = 20 * 60 * 1000;

export function prepareBusinessExportSession(input: {
  slug: string;
  dbName: string;
  signal: AbortSignal;
  getToken: () => string | null;
  current: () => { slug?: string; dbName?: string } | null;
  renew: () => Promise<string | null>;
  now?: () => number;
}) {
  const started = decodeJwtPayload(input.getToken());
  const now = input.now ?? Date.now;
  function valid(token: string | null) {
    input.signal.throwIfAborted();
    const current = input.current();
    const claims = decodeJwtPayload(token);
    if (!current || !started || !claims || current.slug !== input.slug || current.dbName !== input.dbName
      || started.db !== input.dbName || claims.db !== input.dbName || claims.ac !== "admin"
      || claims.sub !== started.sub || claims.iss !== started.iss
      || typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now()) {
      throw new Error("Export session is no longer current");
    }
    return claims.exp * 1000 - now();
  }
  return async <T>(send: () => Promise<T>): Promise<T> => {
    const token = input.getToken();
    if (valid(token) >= MIN_REMAINING_MS) return send();
    // Called after the user confirms saving; cancelling the picker never renews.
    const renewed = await input.renew();
    const currentToken = input.getToken();
    if (!renewed || currentToken !== renewed || valid(currentToken) < MIN_REMAINING_MS) {
      throw new Error("Export session could not be renewed");
    }
    return send();
  };
}
