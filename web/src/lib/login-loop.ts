// Independent of all OIDC keys. No target, identity, error text or tokens persisted.
const KEY = "ck.auth.auto-redirect.v1";
const WINDOW_MS = 60_000;
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
function tab(): Store { return window.sessionStorage; }

export function createLoginLoop(getStore: () => Store = tab, now: () => number = Date.now) {
  return {
    // Fail closed when persistence is unavailable; explicit actions still work.
    automatic(): boolean {
      try {
        const s = getStore(), raw = s.getItem(KEY), t = now();
        if (raw === "paused") return false;
        const value: unknown = raw === null ? [] : JSON.parse(raw);
        if (!Array.isArray(value) || value.length > 3 || !value.every(Number.isSafeInteger)) {
          s.setItem(KEY, "paused");
          return false;
        }
        const recent = (value as number[]).filter(n => n > t - WINDOW_MS);
        if (recent.length >= 3) { s.setItem(KEY, "paused"); return false; }
        s.setItem(KEY, JSON.stringify([...recent, t]));
        return true;
      } catch { return false; }
    },
    workspaceEntered(): void { try { getStore().removeItem(KEY); } catch { /* storage disabled */ } },
  };
}
export const loginLoop = createLoginLoop();

// A user action authorizes only the action itself, not another automatic round.
export async function runLoginAttempt(automatic: boolean, action: () => Promise<void>, gate = loginLoop): Promise<boolean> {
  if (automatic && !gate.automatic()) return false;
  await action();
  return true;
}
