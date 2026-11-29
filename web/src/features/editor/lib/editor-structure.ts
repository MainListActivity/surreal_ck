/**
 * 编辑器结构变更编排（JJI-009）。
 *
 * 两条互相独立的保证：
 *
 * 1. 串行化：改名与结构变更（加列 / 加记录 / 改字段）共用一条队列，
 *    前一个操作没有落库前，后一个不启动。避免「改名还在保存中，
 *    结构变更已经写库并把旧快照带回来」的交错。
 * 2. 权威命名：已提交的智能表名称记在登记表里。数据表运行时持有的是
 *    打开时读到的旧表名，它随后的任何快照都会把 store 里的 label 覆盖回旧名，
 *    界面因此会「回退为 Sheet 1」。登记表让界面始终按已提交的名称显示，
 *    旧快照只影响 store 内部副本，不再静默回退。
 *
 * 本模块是纯逻辑（不依赖 Svelte 与 store），供单测直接构造。
 */

export type EditorMutationQueueState = {
  /** 已入队但尚未结束的操作数（含正在执行的那个）。 */
  pending: number;
  /** 当前是否有操作正在执行。 */
  running: boolean;
};

export type EditorMutationQueue = {
  /** 把任务排进队列；返回任务的执行结果，任务抛错原样抛给调用方。 */
  run<T>(task: () => Promise<T>): Promise<T>;
  readonly state: EditorMutationQueueState;
  subscribe(listener: (state: EditorMutationQueueState) => void): () => void;
};

export function createEditorMutationQueue(): EditorMutationQueue {
  /** 队列尾：始终 resolve，失败的任务不会卡住后续操作。 */
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let running = false;
  const listeners = new Set<(state: EditorMutationQueueState) => void>();

  function state(): EditorMutationQueueState {
    return { pending, running };
  }

  function notify(): void {
    const snapshot = state();
    for (const listener of listeners) listener(snapshot);
  }

  function run<T>(task: () => Promise<T>): Promise<T> {
    pending += 1;
    notify();
    const started = tail.then(async () => {
      running = true;
      notify();
      try {
        return await task();
      } finally {
        running = false;
        pending -= 1;
        notify();
      }
    });
    tail = started.then(() => undefined, () => undefined);
    return started;
  }

  return {
    run,
    get state(): EditorMutationQueueState {
      return state();
    },
    subscribe(listener: (next: EditorMutationQueueState) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type SheetLabelEntry = {
  /** 已提交到库的权威名称；null 表示本会话还没提交过改名。 */
  committed: string | null;
  /** 正在提交中的名称；提交成功或失败后清空。 */
  pending: string | null;
  /** 最近一次提交失败的说明；成功提交后清空。 */
  error: string | null;
};

export type SheetLabelRegistry = {
  /** 记下待提交名称（界面立即显示，避免用户以为没生效）。 */
  begin(sheetId: string, label: string): void;
  /** 提交成功：名称成为权威值。 */
  commit(sheetId: string, label: string): void;
  /** 提交失败：保留已提交名称，记录失败原因（界面明确报错，不静默回退）。 */
  fail(sheetId: string, error: string): void;
  /** 忘记某个表的登记（工作簿切换 / 清理时调用）。 */
  forget(sheetId: string): void;
  entry(sheetId: string): SheetLabelEntry | null;
  /** 界面显示用的名称：待提交 → 已提交 → store 里的名称。 */
  labelFor(sheetId: string, fallback: string): string;
  errorFor(sheetId: string): string | null;
  subscribe(listener: () => void): () => void;
};

export function createSheetLabelRegistry(): SheetLabelRegistry {
  const entries = new Map<string, SheetLabelEntry>();
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function entry(sheetId: string): SheetLabelEntry | null {
    return entries.get(sheetId) ?? null;
  }

  function update(sheetId: string, patch: Partial<SheetLabelEntry>): void {
    const current = entries.get(sheetId) ?? { committed: null, pending: null, error: null };
    entries.set(sheetId, { ...current, ...patch });
    notify();
  }

  return {
    begin(sheetId: string, label: string): void {
      update(sheetId, { pending: label, error: null });
    },
    commit(sheetId: string, label: string): void {
      update(sheetId, { committed: label, pending: null, error: null });
    },
    fail(sheetId: string, error: string): void {
      update(sheetId, { pending: null, error });
    },
    forget(sheetId: string): void {
      if (!entries.delete(sheetId)) return;
      notify();
    },
    entry,
    labelFor(sheetId: string, fallback: string): string {
      const current = entries.get(sheetId);
      if (!current) return fallback;
      return current.pending ?? current.committed ?? fallback;
    },
    errorFor(sheetId: string): string | null {
      return entries.get(sheetId)?.error ?? null;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
