/** Browser-local session retirement. Shared storage contains only a random
 * revision, never a user identifier, ticket, workspace or business content. */
const revisionKey = "ck.session.revision.v1";
const confirmedLoginKey = "ck.session.confirmed-login.v1";
const retiredPrefix = "retired:";
const boundKey = "ck.session.bound.v1";
const loginKey = "ck.session.login.v1";
const noticeKey = "ck.session.remote-end.v1";
const localEndKey = "ck.session.local-end.v1";
const initialRevision = "initial";
const accessKey = "oidc.access_token";
export const tabSessionKeys = [accessKey, "oidc.exp", "oidc.id_token", "oidc.claims", "workspace.books.v1"] as const;

type StorageView = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type TabEnvironment = {
  shared: () => StorageView;
  tab: () => StorageView;
  revision: () => string;
};

export function createBrowserTabSession(env: TabEnvironment) {
  const handlers = new Set<() => void>();
  const beforeCleanup = new Set<() => void>();
  let remoteEnded = false;
  function read(storage: () => StorageView, key: string): string | null | undefined {
    try { return storage().getItem(key); } catch { return undefined; }
  }
  function write(storage: () => StorageView, key: string, value: string): boolean {
    try { storage().setItem(key, value); return true; } catch { return false; }
  }
  function remove(storage: () => StorageView, key: string): void {
    try { storage().removeItem(key); } catch { /* unavailable */ }
  }
  function revision(): string | undefined {
    const value = read(env.shared, revisionKey);
    return value === null ? initialRevision : value;
  }
  function locallyEnded(): boolean { return read(env.tab, localEndKey) === "1"; }
  function pendingSharedLogin(): boolean {
    const current = revision();
    return current?.startsWith(retiredPrefix) === true && read(env.shared, confirmedLoginKey) !== current;
  }
  function requiresExplicitLogin(): boolean { return locallyEnded() || pendingSharedLogin(); }
  function hasSession(): boolean { return Boolean(read(env.tab, accessKey)); }
  function pendingLogin(): string | null | undefined { return read(env.tab, loginKey); }
  function runCleanup(hooks: Iterable<() => void>): void {
    for (const handler of [...hooks]) {
      try { handler(); } catch { /* One cleanup must not prevent the others. */ }
    }
  }
  function retireRemote(): true {
    if (remoteEnded) return true;
    remoteEnded = true;
    write(env.tab, noticeKey, "1");
    for (const key of tabSessionKeys) remove(env.tab, key);
    remove(env.tab, loginKey);
    remove(env.tab, boundKey);
    // The local transport is retired before draft preservation, view unmount
    // and other cleanup hooks. These hooks still run once, synchronously.
    runCleanup([...beforeCleanup, ...handlers]);
    return true;
  }
  function check(): boolean {
    if (remoteEnded || read(env.tab, noticeKey) === "1") return retireRemote();
    const current = revision();
    if (current === undefined) return false; // No cross-tab state is available in a browser blocking shared storage.
    const pending = pendingLogin();
    const bound = read(env.tab, boundKey) ?? initialRevision;
    if ((hasSession() && bound !== current) || (pending != null && pending !== current)) return retireRemote();
    return false;
  }
  return {
    check,
    hasSession,
    requiresExplicitLogin,
    locallyEnded,
    /** Read-only local draft scope. This is the pre-existing random browser
     * revision, not an identity or credential; it never ends or starts a session. */
    draftRevision(): string | null {
      const current = revision();
      const bound = read(env.tab, boundKey);
      if (current === undefined || bound === undefined || remoteEnded || locallyEnded() || !hasSession()) return null;
      const expected = bound ?? initialRevision;
      return current === expected ? expected : null;
    },
    subscribe(handler: () => void, options?: { beforeCleanup: true }): () => void {
      const group = options?.beforeCleanup ? beforeCleanup : handlers;
      group.add(handler);
      if (remoteEnded) handler();
      return () => group.delete(handler);
    },
    endHere(): void {
      // The caller has already cleared local authentication. Retire this
      // tab's transport too, before broadcasting or awaiting account cleanup.
      // Ordinary remote-only listeners must not show the other-tab notice here.
      remove(env.tab, loginKey);
      remove(env.tab, boundKey);
      remove(env.tab, noticeKey);
      write(env.tab, localEndKey, "1");
      remoteEnded = false;
      runCleanup(beforeCleanup);
      try { write(env.shared, revisionKey, retiredPrefix + env.revision()); } catch { /* local logout must still complete */ }
    },
    beginLogin(explicitAfterRemoteEnd = false): boolean {
      if ((check() || requiresExplicitLogin()) && !explicitAfterRemoteEnd) return false;
      remoteEnded = false;
      remove(env.tab, noticeKey);
      // During an explicit account change, only the latest deliberate
      // sign-in may finish. Ordinary logins/refreshes do not advance revisions.
      if (pendingSharedLogin()) {
        remove(env.tab, loginKey);
        if (!write(env.shared, revisionKey, retiredPrefix + env.revision())) return false;
      }
      return write(env.tab, loginKey, revision() ?? initialRevision);
    },
    captureCallback(): string | null {
      if (check()) return null;
      const expected = pendingLogin() ?? initialRevision;
      const current = revision();
      // Accept a pre-release pending callback only before any shared retirement.
      if (current !== undefined && expected !== current) { retireRemote(); return null; }
      return expected;
    },
    callbackCurrent(expected: string): boolean {
      if (check()) return false;
      const current = revision();
      return (pendingLogin() ?? initialRevision) === expected && (current === undefined || expected === current);
    },
    commitLogin(expected: string): boolean {
      // Bind the exact revision captured before redirect, never whichever
      // revision happens to be visible after the callback has returned.
      if (!this.callbackCurrent(expected)) return false;
      return write(env.tab, boundKey, expected);
    },
    finishLogin(expected: string): boolean {
      if (!this.callbackCurrent(expected)) return false;
      // Completion is keyed to the exact revision, not a mutable flag.
      // A late completion cannot open a newer retirement for auto sign-in.
      if (expected.startsWith(retiredPrefix)) write(env.shared, confirmedLoginKey, expected);
      remove(env.tab, loginKey);
      remove(env.tab, noticeKey);
      remove(env.tab, localEndKey);
      return true;
    },
  };
}

export type BrowserTabSession = ReturnType<typeof createBrowserTabSession>;
export const browserTabSession: BrowserTabSession | undefined = typeof window === "undefined" ? undefined : createBrowserTabSession({
  shared: () => window.localStorage,
  tab: () => window.sessionStorage,
  revision: () => crypto.randomUUID(),
});
if (browserTabSession && typeof window.addEventListener === "function") {
  const session = browserTabSession;
  const check = () => { session.check(); };
  window.addEventListener("storage", (event) => { if (event.key === revisionKey || event.key === null) check(); });
  window.addEventListener("pageshow", check);
  window.addEventListener("focus", check);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", check);
}
