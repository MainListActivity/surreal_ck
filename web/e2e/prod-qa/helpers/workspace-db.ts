// prod-qa 数据库直连辅助：先进入目标工作区并等待目标库票据，再严格按 connect -> authenticate -> use 建连。
import type { Page } from "@playwright/test";
import { RecordId, Surreal } from "surrealdb";
import { extractWorkspaceSlugFromUrl, formatRecordId, isSafeEntityTableName, isSafeWorkbookId } from "./claims-import";

export interface SurrealDbLike {
  connect(url: string, opts?: { reconnect?: boolean }): Promise<unknown>;
  authenticate(token: string): Promise<unknown>;
  use(target: { namespace: string; database: string }): Promise<unknown>;
  close(): Promise<unknown>;
  query<T extends unknown[] = unknown[]>(sql: string, bindings?: Record<string, unknown>): Promise<T>;
}

export interface WorkspaceTokenInfo {
  token: string;
  namespace: string;
  database: string;
}

export interface WorkbookRow {
  id?: unknown;
  name?: unknown;
}

export interface SheetRow {
  id?: unknown;
  workbook?: unknown;
  table_name?: unknown;
}

export interface WorkbookSnapshot {
  id: string;
  name: string;
  sheets: Array<{ id: string; tableName: string }>;
}

export function decodeJwtPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  if (!part) throw new Error("QA access token 不是 JWT");
  const base64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  const parsed = JSON.parse(Buffer.from(base64, "base64").toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("QA access token claims 形状错误");
  }
  return parsed as Record<string, unknown>;
}

export function assertTrustedSurrealUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "wss:" || url.hostname !== "data.maplayer.top" || url.pathname !== "/rpc") {
    throw new Error("QA_SURREAL_URL 不是可信生产 SurrealDB /rpc 端点，停止以避免票据外发");
  }
  return url.toString();
}

export async function resolveTargetWorkspaceDbName(
  page: Page,
  baseUrl: string,
  targetSlug: string,
  timeoutMs = 30_000,
): Promise<string> {
  const endpoint = new URL("/api/session/workspaces", baseUrl).toString();
  const deadline = Date.now() + timeoutMs;
  let lastStatus = "pending";
  while (Date.now() < deadline) {
    const result = await page.evaluate(async (url: string) => {
      const token = sessionStorage.getItem("oidc.access_token");
      if (!token) return { ok: false as const, reason: "no-token" };
      try {
        const res = await fetch(url, {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (!res.ok) return { ok: false as const, reason: `http-${res.status}` };
        const data = await res.json() as { workspaces?: Array<{ slug?: unknown; dbName?: unknown }> };
        return { ok: true as const, workspaces: Array.isArray(data?.workspaces) ? data.workspaces : [] };
      } catch (err) {
        return { ok: false as const, reason: err instanceof Error ? err.name : "fetch-error" };
      }
    }, endpoint);
    if (result.ok) {
      const hit = result.workspaces.find((w) => w.slug === targetSlug && typeof w.dbName === "string" && w.dbName.length > 0);
      if (hit && typeof hit.dbName === "string") return hit.dbName;
      throw new Error(`工作区列表未找到目标 slug=${targetSlug} 对应的 dbName`);
    }
    lastStatus = result.reason;
    await page.waitForTimeout(500);
  }
  throw new Error(`获取目标工作区 ${targetSlug} 的 dbName 超时（最后状态=${lastStatus}）`);
}

export async function waitForWorkspaceToken(
  page: Page,
  options: {
    baseUrl: string;
    targetSlug?: string;
    expectedDbName?: string;
    timeoutMs?: number;
  },
): Promise<WorkspaceTokenInfo> {
  const timeoutMs = options.timeoutMs ?? 45_000;
  const targetSlug = options.targetSlug?.trim() || "";
  if (targetSlug) {
    const currentSlug = extractWorkspaceSlugFromUrl(page.url());
    if (currentSlug !== targetSlug) {
      await page.goto(`${options.baseUrl}/w/${encodeURIComponent(targetSlug)}`, {
        waitUntil: "domcontentloaded",
      });
    }
    await page.waitForURL((url) => extractWorkspaceSlugFromUrl(url.toString()) === targetSlug, {
      timeout: timeoutMs,
    });
  }

  const expectedDbName = options.expectedDbName
    ?? (targetSlug ? await resolveTargetWorkspaceDbName(page, options.baseUrl, targetSlug, timeoutMs) : undefined);

  const deadline = Date.now() + timeoutMs;
  let lastDb = "(none)";
  let lastNs = "(none)";
  while (Date.now() < deadline) {
    const token = await page.evaluate(() => sessionStorage.getItem("oidc.access_token"));
    if (token) {
      try {
        const claims = decodeJwtPayload(token);
        const namespace = typeof claims.ns === "string" && claims.ns ? claims.ns : "main";
        const database = typeof claims.db === "string" ? claims.db : "";
        lastNs = namespace;
        lastDb = database || "(empty)";
        const matchesExpected = expectedDbName ? database === expectedDbName : true;
        if (namespace === "main" && database && database !== "_system" && matchesExpected) {
          return { token, namespace, database };
        }
      } catch {
        lastDb = "(invalid-jwt)";
      }
    }
    await page.waitForTimeout(500);
  }
  throw new Error(
    `等待目标工作区数据库票据超时（targetSlug=${targetSlug || "(unspecified)"}, expectedDb=${expectedDbName ?? "(non-_system)"}, lastNs=${lastNs}, lastDb=${lastDb}）`,
  );
}

export async function openAuthenticatedWorkspaceDb<T extends SurrealDbLike = Surreal>(
  page: Page,
  options: {
    baseUrl: string;
    targetSlug?: string;
    expectedDbName?: string;
    timeoutMs?: number;
    surrealUrl?: string;
    createClient?: () => T;
  },
): Promise<{ db: T; token: string; namespace: string; database: string }> {
  const surrealUrl = assertTrustedSurrealUrl(options.surrealUrl ?? (process.env.QA_SURREAL_URL || "wss://data.maplayer.top/rpc"));
  const { token, namespace, database } = await waitForWorkspaceToken(page, options);
  const db = options.createClient ? options.createClient() : (new Surreal() as unknown as T);
  try {
    // 生产 SurrealDB 拒绝未登录连接先执行 use；必须严格按 connect -> authenticate -> use 顺序调用。
    await db.connect(surrealUrl, { reconnect: false });
    await db.authenticate(token);
    await db.use({ namespace, database });
    return { db, token, namespace, database };
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}

export async function deleteWorkbookExact(db: SurrealDbLike, workbookId: string): Promise<void> {
  const normalizedId = formatRecordId(workbookId);
  if (!isSafeWorkbookId(normalizedId)) {
    throw new Error(`非法工作簿 ID 格式：${workbookId}`);
  }
  const workbookRecordId = new RecordId("workbook", normalizedId.slice("workbook:".length));
  const [sheetRows] = await db.query<[Array<{ id?: unknown; table_name?: unknown }>]>(
    "SELECT id, table_name FROM sheet WHERE workbook = $workbookId;",
    { workbookId: workbookRecordId },
  );
  for (const row of sheetRows ?? []) {
    const tableName = typeof row.table_name === "string" ? row.table_name : "";
    if (!tableName) continue;
    if (!isSafeEntityTableName(tableName)) {
      throw new Error(`异常实体表名，拒绝删除：${tableName}`);
    }
    await db.query(`REMOVE TABLE IF EXISTS ${tableName};`);
  }
  await db.query("DELETE sheet WHERE workbook = $workbookId;", { workbookId: workbookRecordId });
  await db.query("DELETE dashboard_page WHERE workbook = $workbookId;", { workbookId: workbookRecordId });
  await db.query("DELETE $workbookId;", { workbookId: workbookRecordId });
  const [remaining] = await db.query<[Array<{ id?: unknown }>]>(
    "SELECT id FROM $workbookId;",
    { workbookId: workbookRecordId },
  );
  if ((remaining ?? []).length > 0) {
    throw new Error(`工作簿 ${workbookId} 删除后仍存在`);
  }
}

export function buildWorkbookSnapshots(
  workbooks: readonly WorkbookRow[],
  sheets: readonly SheetRow[],
): WorkbookSnapshot[] {
  const sheetsByWorkbook = new Map<string, Array<{ id: string; tableName: string }>>();
  for (const sheet of sheets) {
    const wbId = formatRecordId(sheet.workbook);
    const id = formatRecordId(sheet.id);
    if (!wbId || !id) continue;
    const list = sheetsByWorkbook.get(wbId) ?? [];
    list.push({
      id,
      tableName: typeof sheet.table_name === "string" ? sheet.table_name : "",
    });
    sheetsByWorkbook.set(wbId, list);
  }
  return workbooks
    .map((wb) => {
      const id = formatRecordId(wb.id);
      const name = typeof wb.name === "string" ? wb.name : "";
      const wbSheets = (sheetsByWorkbook.get(id) ?? []).sort((a, b) => a.id.localeCompare(b.id));
      return { id, name, sheets: wbSheets };
    })
    .filter((wb) => wb.id.length > 0)
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function verifyOneOffCleanupPrecondition(params: {
  workbooks: readonly WorkbookRow[];
  sheets: readonly SheetRow[];
  targetWorkbookId: string;
  targetWorkbookName: string;
  expectedOtherCount: number;
}): { target: WorkbookSnapshot; othersBefore: WorkbookSnapshot[] } {
  const snapshots = buildWorkbookSnapshots(params.workbooks, params.sheets);
  const target = snapshots.find((item) => item.id === params.targetWorkbookId);
  if (!target) {
    throw new Error(`前置核对失败：未找到目标工作簿 ${params.targetWorkbookId}，停止删除`);
  }
  if (target.name !== params.targetWorkbookName) {
    throw new Error(
      `前置核对失败：目标工作簿 ${params.targetWorkbookId} 名称不匹配（期望=${params.targetWorkbookName}，实际=${target.name}），停止删除`,
    );
  }
  const othersBefore = snapshots.filter((item) => item.id !== params.targetWorkbookId);
  if (othersBefore.length !== params.expectedOtherCount) {
    throw new Error(
      `前置核对失败：除目标外的其余工作簿数量不为 ${params.expectedOtherCount}（实际=${othersBefore.length}），停止删除`,
    );
  }
  return { target, othersBefore };
}

export function verifyOneOffCleanupPostcondition(params: {
  workbooks: readonly WorkbookRow[];
  sheets: readonly SheetRow[];
  targetWorkbookId: string;
  othersBefore: readonly WorkbookSnapshot[];
}): WorkbookSnapshot[] {
  const after = buildWorkbookSnapshots(params.workbooks, params.sheets);
  if (after.some((item) => item.id === params.targetWorkbookId)) {
    throw new Error(`后置核对失败：目标工作簿 ${params.targetWorkbookId} 仍然存在`);
  }
  const expectedJson = JSON.stringify(params.othersBefore);
  const actualJson = JSON.stringify(after);
  if (actualJson !== expectedJson) {
    throw new Error(
      `后置核对失败：其余工作簿快照发生变化（期望数量=${params.othersBefore.length}，实际数量=${after.length}）`,
    );
  }
  return after;
}
