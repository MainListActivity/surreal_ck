import type { SurrealConn } from "./surreal";

export type MembershipChange = "removed" | "demoted";
type Member = { is_admin?: boolean; disabled_at?: unknown };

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
) {
  const subscription = new AbortController();
  let revision = 0;
  function stop() {
    subscription.abort();
    clearInterval(fallback);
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

  // One small read per visible minute as a backstop for missed notifications.
  const fallback = setInterval(() => {
    if (typeof document === "undefined" || document.visibilityState !== "hidden") void check();
  }, 60_000);
  const off = conn.subscribe("disconnected", stop);
  void conn.liveTable("user", () => { void check(); }, {
    memberSubject: subject, signal: subscription.signal, onSubscribed: () => { void check(); },
    onPaused: () => { revision++; },
  }).catch(() => { void check(); });
  return { stop };
}
