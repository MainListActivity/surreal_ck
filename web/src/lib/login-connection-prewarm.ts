// A marker for immutable, same-origin static assets only. It carries no
// identity, session, token, workspace or authorization information.
export const LOGIN_CONNECTION_PREWARM_KEY = "ck.login-connection-prewarm";
export const LOGIN_CONNECTION_PREWARM_META = "login-connection-prewarm";
type IntentStorage = Pick<Storage, "getItem" | "removeItem">;

export function consumeLoginConnectionIntent(topLevel: boolean, storage: () => IntentStorage): boolean {
  if (!topLevel) return false;
  try {
    const local = storage();
    const wanted = local.getItem(LOGIN_CONNECTION_PREWARM_KEY) === "1";
    local.removeItem(LOGIN_CONNECTION_PREWARM_KEY);
    return wanted;
  } catch {
    // Storage failures must never block authentication or startup.
    return false;
  }
}

export function prewarmLoginConnection(content: string, request: typeof fetch): void {
  const files = new Set(content.split(" ").filter(file => /^assets\/[\w.-]+-[\w-]{8}\.js$/u.test(file)));
  for (const file of files) {
    void request("/" + file, { priority: "low" }).catch(() => {});
  }
}
