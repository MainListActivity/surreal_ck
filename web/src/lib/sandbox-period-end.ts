export type PeriodEndState = "pending" | "executing" | "retryable" | "applied" | "canceled" | "failed" | "missed" | null;

export type PeriodEndErrorKey =
  | "unavailable"
  | "forbidden"
  | "ineligible"
  | "periodEndOnly"
  | "priceUnavailable"
  | "periodEnded"
  | "seatsInUse"
  | "membersUnavailable"
  | "conflict"
  | "windowClosed"
  | "providerMismatch"
  | "cancelUnverified"
  | "cancelRace"
  | "noPending"
  | "pending"
  | "immediatePending"
  | "generic";

export function periodEndInFlight(state: PeriodEndState, effectiveProjectionAt: string | null) {
  return state === "pending" || state === "executing" || state === "retryable"
    || (state === "applied" && !effectiveProjectionAt);
}

export function periodEndControls(input: {
  enabled: boolean;
  checked: boolean;
  needsRefresh: boolean;
  inFlight: boolean;
  cancelable: boolean;
}) {
  const unverified = input.enabled && (!input.checked || input.needsRefresh);
  return {
    unverified,
    canImmediate: !unverified && !input.inFlight,
    canSchedule: !unverified && !input.inFlight,
    canCancel: !unverified && input.cancelable,
  };
}

export function periodEndErrorKey(code: string): PeriodEndErrorKey {
  switch (code) {
    case "paddle-change-unavailable": return "unavailable";
    case "paddle-change-forbidden": return "forbidden";
    case "paddle-change-ineligible": return "ineligible";
    case "paddle-change-period-end-only": return "periodEndOnly";
    case "paddle-change-price-unavailable": return "priceUnavailable";
    case "paddle-change-period-ended": return "periodEnded";
    case "paddle-change-seats-in-use": return "seatsInUse";
    case "paddle-change-members-unavailable": return "membersUnavailable";
    case "paddle-change-period-end-pending": return "pending";
    case "paddle-change-immediate-pending": return "immediatePending";
    case "paddle-change-conflict": return "conflict";
    case "paddle-change-cancel-window-closed": return "windowClosed";
    case "paddle-change-provider-mismatch": return "providerMismatch";
    case "paddle-change-cancel-unverified": return "cancelUnverified";
    case "paddle-change-cancel-race": return "cancelRace";
    case "paddle-change-no-pending": return "noPending";
    default: return "generic";
  }
}

export function periodEndCancelDeadline(effectiveAt: string | null) {
  if (!effectiveAt) return null;
  const value = new Date(effectiveAt);
  if (Number.isNaN(value.getTime())) return null;
  return new Date(value.getTime() - 35 * 60_000).toISOString();
}
