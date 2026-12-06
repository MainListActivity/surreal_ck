type TabStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function claimsPortalTabSession(
  slug: string,
  linkToken: string,
  storage: () => TabStorage = () => sessionStorage,
) {
  const key = `claims-portal:session:v1:${JSON.stringify([slug, linkToken])}`;
  return {
    read(): string | null {
      try { return storage().getItem(key); } catch { return null; }
    },
    save(token: string) {
      try { storage().setItem(key, token); } catch { /* 浏览器禁用存储时，当前页面仍可继续。 */ }
    },
    clear() {
      try { storage().removeItem(key); } catch { /* 内存中的会话仍会清除。 */ }
    },
  };
}
