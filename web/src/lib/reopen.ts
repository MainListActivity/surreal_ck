import { clearBooks, snapshotKey } from "./auth";
import { decodeJwtPayload, tokenMatchesWorkspaceScope } from "./switch-workspace";
import { createStartupSession } from "./startup-workspace";

export type BookLink = { id: string; name: string };

function scope(token: string | null, slug: string) {
  const p = decodeJwtPayload(token);
  if (!p || !slug || typeof p.iss !== "string" || typeof p.sub !== "string" || !p.sub
    || p.ns !== "main" || typeof p.db !== "string" || (p.ac !== "admin" && p.ac !== "participant")
    || !tokenMatchesWorkspaceScope(token, { dbName: p.db, role: p.ac })) return;
  return JSON.stringify([p.iss, p.sub, p.ns, p.db, p.ac, slug]);
}

export function saveBooks(token: string | null, slug: string, rows: Record<string, unknown>[]) {
  const key = scope(token, slug);
  clearBooks();
  if (!key || !rows.length) return;
  const links = rows.slice(0, 40).map(row => ({ id: String(row.id), name: row.name }));
  try {
    const data = JSON.stringify({ key, slug, time: Date.now(), links });
    if (data.length <= 16384) sessionStorage.setItem(snapshotKey, data);
  } catch { /* storage is optional */ }
}

// 只在同一标签页、同一首页重开时使用。登记表本身不能证明库内账号仍有效。
export async function reopen(slug: string | undefined, current: () => string | null) {
  const token = current();
  let links: BookLink[];
  try {
    const data = JSON.parse(sessionStorage.getItem(snapshotKey) ?? "null");
    if (typeof data?.slug !== "string") return;
    slug ??= String(data.slug);
    const key = scope(token, slug);
    if (!key || data?.key !== key || !Number.isFinite(data.time) || Math.abs(Date.now() - data.time) > 1800000
      || !Array.isArray(data.links) || !data.links.length || data.links.length > 40
      || !data.links.every((b: BookLink) => typeof b?.id === "string" && b.id.startsWith("workbook:") && typeof b.name === "string")) return;
    links = data.links;
  } catch { return; }
  const result = await createStartupSession(current)?.request({ recheckSlug: slug });
  if (token !== current()) return;
  const target = result?.kind === "choices" ? result.workspaces[0] : undefined;
  if (!target || target.pending || target.availability || target.slug !== slug || !tokenMatchesWorkspaceScope(token, target)) {
    clearBooks();
    return { denied: result?.kind === "choices" && (!target || target.availability === "inactive") };
  }
  return { links, target };
}
