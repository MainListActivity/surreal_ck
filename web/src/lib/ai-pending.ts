export function pendingRunKey(slug: string): string {
  return `sck.ai.pending:${slug}`;
}

/** 关闭的抽屉仍须恢复当前工作区未结束的任务，其他工作区不加载。 */
export function pendingRun(slug: string, storage?: Pick<Storage, "getItem">): string | null {
  try {
    return storage?.getItem(pendingRunKey(slug)) ?? null;
  } catch {
    return null;
  }
}
