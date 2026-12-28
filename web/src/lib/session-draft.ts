/**
 * 会话草稿仓库（P0 保全链，2026-12-11 老板裁决）：
 * 整页跳转重登录前的未保存内容——表格草稿、会议主持席、表单——持续写入
 * sessionStorage，回签后按用户+工作区恢复。
 *
 * 共享设备约束（老板原话：不得把草稿明文长期留在共享设备上）：
 * - 命名空间绑定用户 sub 与工作区 db——`ckdraft.v1.<sub>.<wsDb>`。
 * - 每次配置命名空间时扫描全部草稿键：sub 不是当前用户的条目立即清除
 *   （换账号登录即清，即使同工作区也清）。
 * - sessionStorage 随标签页关闭消亡，不落 localStorage/IndexedDB——
 *   「长期」上限就是当前标签页会话。
 *
 * 捕获模型是「输入即写」而非「跳转时快照」：光标每次变动就持久化，
 * runSessionPreservers 只需要求各模块做最后一次 flush——即使快照时机
 * 错过也最多丢最后几百毫秒的输入。
 */

export type DraftKind = "grid-cell" | "grid-row" | "meeting-presence" | "form-field";

export interface DraftEntry {
  kind: DraftKind;
  /** 同 kind 内唯一：表格是 table/rowId/columnKey，会议是房间，表单是页面+字段。 */
  key: string;
  /** 人类可读的一行摘要（列表展示用，不含完整内容）。 */
  label: string;
  /** 草稿载荷：表格是文本，会议是参与状态，表单是字段值。 */
  value: unknown;
  /** 捕获时的页面路径——恢复导航用。 */
  pagePath: string;
  updatedAt: number;
  /** Only used for new-record drafts, matching the existing local session revision. */
  recordSession?: string | null;
}

interface DraftStoreShape {
  version: 1;
  entries: DraftEntry[];
}

const PREFIX = "ckdraft.v1.";
// 仅约束表格、表单。会议席位由入会/离会流程管理。
const EDITOR_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const EDITOR_LIMIT = 100;

function storage(): Storage | undefined {
  try { return typeof window === "undefined" ? undefined : window.sessionStorage; }
  catch { return undefined; }
}

let currentNamespace: string | null = null;
let recordDraftSessionRevision: string | null = null;

/** Only the existing authenticated workspace-entry lifecycle enables new
 * record draft storage. Explicit local/other-tab retirement disables its
 * writers before later preservation callbacks can run. */
export function activateRecordDraftSession(revision: string | null): void {
  recordDraftSessionRevision = revision;
  if (!revision) return; // An unverifiable session must not restore or save new rows.
  const store = storage();
  if (!store) return;
  try {
    // A suspended/old tab may have missed its ordinary retirement signal.
    // Only this feature's drafts from an ended revision are retired here.
    const keys = Array.from({ length: store.length }, (_, i) => store.key(i));
    for (const key of keys) {
      if (!key?.startsWith(PREFIX)) continue;
      const shape = readStore(key);
      const entries = shape.entries.filter(entry => !isNewRecordDraft(entry) || entry.recordSession === revision);
      if (entries.length !== shape.entries.length) writeStore({ version: 1, entries }, key);
    }
  } catch { /* Inaccessible storage never permits recovery. */ }
}

export function recordDraftNamespace(): string | null {
  return recordDraftSessionRevision ? currentNamespace : null;
}

export function currentRecordDraftRevision(): string | null {
  return recordDraftSessionRevision;
}

/** Internal opaque scope includes the already established local revision —
 * a later sign-in to the same account/workbook cannot reuse a stale writer. */
export function recordDraftScope(): string | null {
  const ns = recordDraftNamespace();
  return ns ? JSON.stringify([ns, recordDraftSessionRevision]) : null;
}

function isNewRecordDraft(entry: Pick<DraftEntry, "kind" | "value">): boolean {
  if (entry.kind === "grid-row") return true;
  const rowId = entry.kind === "grid-cell" && entry.value && typeof entry.value === "object"
    ? (entry.value as { rowId?: unknown }).rowId : undefined;
  return typeof rowId === "string" && rowId.startsWith("__draft:");
}

/** Remove only new-record drafts (including their active cell captures)
 * across this tab's workspaces. Ordinary existing-row, form and meeting
 * draft policy stays unchanged. The inactive guard rejects late writers. */
export function retireRecordDraftSession(): void {
  recordDraftSessionRevision = null;
  const store = storage();
  if (!store) return;
  try {
    const keys = Array.from({ length: store.length }, (_, i) => store.key(i));
    for (const key of keys) {
      if (!key?.startsWith(PREFIX)) continue;
      const shape = readStore(key);
      const entries = shape.entries.filter(entry => !isNewRecordDraft(entry));
      if (entries.length !== shape.entries.length) writeStore({ version: 1, entries }, key);
    }
  } catch { /* An inaccessible storage does not interrupt the normal sign-out. */ }
}

/** encodeURIComponent 不转义 . - _ 等 unreserved 字符——sub 可能带点（email 形态），
 * 裸点会与分隔符歧义。统一把 . 折成 %2E（百分号编码合法且不产生碰撞：
 * 原串里的 % 已被编成 %25）。 */
function encodeSegment(value: string): string {
  return encodeURIComponent(value).replace(/\./g, "%2E");
}

function namespaceKey(subject: string, workspaceDb: string): string {
  return `${PREFIX}${encodeSegment(subject)}.${encodeSegment(workspaceDb)}`;
}

/** 配置当前用户+工作区命名空间；同时清除所有不属于该用户的草稿（换号即清）。 */
export function configureSessionDrafts(subject: string, workspaceDb: string): void {
  // A failed storage reconfiguration must not leave the old workspace's
  // namespace active. Normal sign-in/renewal still use the existing key.
  currentNamespace = null;
  const store = storage();
  if (!store) return;
  const wanted = namespaceKey(subject, workspaceDb);
  const doomed: string[] = [];
  try {
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (!key || !key.startsWith(PREFIX)) continue;
      // sub contains no literal dot, so the first separator is unambiguous.
      const subPart = key.slice(PREFIX.length).split(".")[0] ?? "";
      if (subPart !== encodeSegment(subject)) doomed.push(key);
    }
    for (const key of doomed) store.removeItem(key);
    currentNamespace = wanted;
    trimEditorDrafts(store);
  } catch { currentNamespace = null; }
}

/** 登出/会话清除时复位——避免下一账号在配置前误读上一命名空间。 */
export function resetSessionDraftNamespace(): void {
  currentNamespace = null;
}

/** 捕获时刻的命名空间快照——dot 口径：命名空间按捕获时身份与工作区固定。
 * 编辑会话开头调一次钉住，后续 save/remove 都带这个钉子走；
 * 中途切工作区/换号不得把上次的草稿写进新命名空间、也不得清错。 */
export function currentDraftNamespace(): string | null {
  return currentNamespace;
}

function readStore(namespace?: string | null): DraftStoreShape {
  const store = storage();
  const ns = namespace ?? currentNamespace;
  if (!store || !ns) return { version: 1, entries: [] };
  try {
    const raw = store.getItem(ns);
    if (!raw) return { version: 1, entries: [] };
    const parsed = JSON.parse(raw) as DraftStoreShape;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      return { version: 1, entries: [] };
    }
    const cutoff = Date.now() - EDITOR_MAX_AGE;
    const entries = parsed.entries.filter(e => e.kind === "meeting-presence" || e.updatedAt > cutoff);
    if (entries.length !== parsed.entries.length) writeStore({ version: 1, entries }, ns);
    return { version: 1, entries };
  } catch {
    return { version: 1, entries: [] };
  }
}

function writeStore(shape: DraftStoreShape, namespace?: string | null): boolean {
  const store = storage();
  const ns = namespace ?? currentNamespace;
  if (!store || !ns) return false;
  try {
    if (shape.entries.length === 0) {
      store.removeItem(ns);
    } else {
      store.setItem(ns, JSON.stringify(shape));
    }
    return true;
  } catch {
    // sessionStorage 写失败（配额/隐私模式）不阻断业务输入，也不为未落盘的新草稿淘汰其他条目。
    return false;
  }
}

// 只在配置工作区和新增条目时跨库检查，连续输入不反复扫描整个标签页。
// 读存储可能顺带删除过期的空命名空间，先固定键列表。
function trimEditorDrafts(store: Storage, newest?: DraftEntry, target?: string): void {
  const keys = Array.from({ length: store.length }, (_, i) => store.key(i));
  const buckets = new Map<string, DraftStoreShape>();
  const candidates: DraftEntry[] = [];
  for (const key of keys) {
    if (!key?.startsWith(PREFIX)) continue;
    const bucket = readStore(key);
    buckets.set(key, bucket);
    for (const entry of bucket.entries) {
      if (entry.kind === "meeting-presence") continue;
      if (key === target && entry.kind === newest?.kind && entry.key === newest.key) continue;
      candidates.push(entry);
    }
  }
  const excess = candidates.length + (newest ? 1 : 0) - EDITOR_LIMIT;
  if (excess <= 0) return;
  const expired = new Set(candidates.sort((a, b) => a.updatedAt - b.updatedAt).slice(0, excess));
  for (const [key, bucket] of buckets) {
    const entries = bucket.entries.filter(entry => !expired.has(entry));
    if (entries.length !== bucket.entries.length) writeStore({ version: 1, entries }, key);
  }
}

export function saveDraft(entry: Omit<DraftEntry, "updatedAt">, namespace?: string | null): boolean {
  const ns = namespace ?? currentNamespace;
  const newRecord = isNewRecordDraft(entry);
  const revision = recordDraftSessionRevision;
  if (!ns || (newRecord && (!revision || ns !== currentNamespace
      || (entry.recordSession !== undefined && entry.recordSession !== revision)))) return false;
  if (newRecord) {
    // Don't overwrite other drafts when a read could not be confirmed.
    try {
      const store = storage();
      if (!store) return false;
      const raw = store.getItem(ns);
      if (raw) {
        const parsed = JSON.parse(raw) as DraftStoreShape;
        if (parsed.version !== 1 || !Array.isArray(parsed.entries)) return false;
      }
    } catch { return false; }
  }
  const shape = readStore(ns);
  const next: DraftEntry = { ...entry, updatedAt: Date.now(), ...(newRecord ? { recordSession: revision } : {}) };
  const index = shape.entries.findIndex((e) => e.kind === entry.kind && e.key === entry.key);
  if (index >= 0) {
    shape.entries[index] = next;
  } else {
    shape.entries.push(next);
  }
  if (!writeStore(shape, ns)) return false;
  if (index < 0 && entry.kind !== "meeting-presence") {
    const store = storage();
    if (store) trimEditorDrafts(store, next, ns);
  }
  return true;
}

export function removeDraft(kind: DraftKind, key: string, namespace?: string | null): boolean {
  const ns = namespace ?? currentNamespace;
  const store = storage();
  if (!ns || !store) return false;
  try { store.getItem(ns); } catch { return false; }
  const shape = readStore(ns);
  const next = shape.entries.filter((e) => !(e.kind === kind && e.key === key));
  if (next.length !== shape.entries.length) {
    return writeStore({ version: 1, entries: next }, ns);
  }
  return true;
}

export function loadDrafts(kind?: DraftKind, namespace?: string | null): DraftEntry[] {
  const ns = namespace ?? currentNamespace;
  const entries = readStore(ns).entries.filter(entry => !isNewRecordDraft(entry)
    || (recordDraftSessionRevision && entry.recordSession === recordDraftSessionRevision && ns === currentNamespace));
  return kind ? entries.filter((e) => e.kind === kind) : entries;
}

export function clearDrafts(kind?: DraftKind): void {
  if (!currentNamespace) return;
  if (!kind) {
    writeStore({ version: 1, entries: [] });
    return;
  }
  writeStore({ version: 1, entries: readStore().entries.filter((e) => e.kind !== kind) });
}
