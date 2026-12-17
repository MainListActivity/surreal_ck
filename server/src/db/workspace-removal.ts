// 只跟踪当前进程正在清理的库。跨进程和重启后仍须以 _system 登记及物理目录为准。
const removing = new Map<string, number>();
const listeners = new Set<(database: string) => void>();

export function onWorkspaceRemoval(listener: (database: string) => void) {
  listeners.add(listener);
  for (const name of removing.keys()) listener(name);
  return () => listeners.delete(listener);
}

export function workspaceRemoving(database: string) {
  return removing.has(database);
}

export async function duringWorkspaceRemoval<T>(database: string, remove: () => Promise<T>) {
  removing.set(database, (removing.get(database) ?? 0) + 1);
  try {
    for (const listener of listeners) listener(database);
    return await remove();
  } finally {
    const remaining = (removing.get(database) ?? 1) - 1;
    if (remaining) removing.set(database, remaining);
    else removing.delete(database);
  }
}
