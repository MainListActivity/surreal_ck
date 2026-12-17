import { Uuid } from "surrealdb";
import type { LiveMessage, SurrealConn } from "./surreal";
import { WORKSPACE_MEMBER_RECHECK } from "@surreal-ck/shared/workspace-member-recheck";

export type MembershipChange = "removed" | "demoted";
type Member = { is_admin?: boolean; disabled_at?: unknown };
export type CurrentMembership = "admin" | "participant" | "removed" | "unknown";
type ReadCurrent = (signal: AbortSignal) => Promise<CurrentMembership>;
const WAKE_SPACING_MS = 6_000;
const WAKE_LIMIT_MS = 4_000;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

/**
 * This is a client invalidation signal, not a replacement for server permissions.
 * The LIVE payload never grants access. Re-check only the signed-in user, also
 * after subscribing/resuming to close the subscribe/read race. No HTTP polling.
 */
export function monitorMembership(
  conn: SurrealConn,
  subject: string,
  role: "admin" | "participant",
  onChange: (reason: MembershipChange) => void,
  readCurrent?: ReadCurrent,
) {
  const subscription = new AbortController();
  let revision = 0;
  let wakeDue: ReturnType<typeof setTimeout> | undefined;
  let lastWake = Number.NEGATIVE_INFINITY;
  let wakeInFlight = false;
  let wakePending = false;
  const seenWake = new Set<string>();
  function stop() {
    subscription.abort();
    clearInterval(fallback);
    clearTimeout(wakeDue);
    off();
  }

  async function check() {
    if (subscription.signal.aborted || conn.status !== "connected") return;
    const current = ++revision;
    let member: Member | undefined;
    try {
      [member] = await conn.query<Member>(
        "SELECT is_admin, disabled_at FROM user WHERE id = fn::current_user() AND kind = 'human' LIMIT 1",
      );
    } catch {
      // A transient transport error is not evidence of revocation.
      return;
    }
    if (subscription.signal.aborted || current !== revision || conn.status !== "connected") return;
    const reason = !member || member.disabled_at != null ? "removed"
      : role === "admin" && member.is_admin !== true ? "demoted" : null;
    if (!reason) return;
    stop();
    onChange(reason);
  }

  function scheduleWake() {
    if (!readCurrent || !wakePending || wakeInFlight || wakeDue !== undefined ||
        subscription.signal.aborted || conn.status !== "connected") return;
    const delay = Math.max(0, lastWake + WAKE_SPACING_MS - performance.now());
    if (delay) {
      // A one-shot for an already received hint, not an additional poll.
      wakeDue = setTimeout(() => { wakeDue = undefined; scheduleWake(); }, Math.ceil(delay));
      return;
    }
    wakePending = false;
    wakeInFlight = true;
    lastWake = performance.now();
    const current = ++revision;
    const signal = AbortSignal.any([subscription.signal, AbortSignal.timeout(WAKE_LIMIT_MS)]);
    void readCurrent(signal).then((state) => {
      if (signal.aborted || current !== revision || conn.status !== "connected") return;
      const reason = state === "removed" ? "removed" : role === "admin" && state === "participant" ? "demoted" : null;
      if (reason) {
        stop();
        onChange(reason);
      }
    }).catch(() => {
      // A network failure, old origin, unknown/mismatched data or auth failure
      // is not permission state; the original workspace recovery remains.
    }).finally(() => {
      wakeInFlight = false;
      scheduleWake();
    });
  }

  function receive(message: LiveMessage) {
    if (!readCurrent) { void check(); return; }
    if (message.action !== "CREATE" && message.action !== "UPDATE") return;
    const raw = message.value.revision;
    const signalId = typeof raw === "string" || raw instanceof Uuid ? String(raw).toLowerCase() : "";
    if (!uuid.test(signalId) || seenWake.has(signalId)) return;
    if (seenWake.size >= 16) {
      const first = seenWake.values().next().value;
      if (first !== undefined) seenWake.delete(first);
    }
    seenWake.add(signalId);
    wakePending = true;
    scheduleWake();
  }

  // One small read per visible minute as a backstop for missed notifications.
  const fallback = setInterval(() => {
    if (typeof document === "undefined" || document.visibilityState !== "hidden") void check();
  }, 60_000);
  const off = conn.subscribe("disconnected", stop);
  void conn.liveTable(readCurrent ? WORKSPACE_MEMBER_RECHECK : "user", receive, {
    memberSubject: subject, signal: subscription.signal, onSubscribed: () => { void check(); scheduleWake(); },
    onPaused: () => { revision++; },
  }).catch(() => { void check(); });
  return { stop };
}
