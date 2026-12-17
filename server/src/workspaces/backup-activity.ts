import { accessSync, constants, statSync } from "node:fs";

// v4 的 oneshot 单元在启动前创建运行目录，退出后删除。只查目录项，不读回执。
const directory = "/run/surreal-ck-backup";
export function reportBackupVisibility() {
  try {
    accessSync("/run", constants.X_OK);
    console.info("[reserve] backup visibility", { searchable: true, present: !!statSync(directory, { throwIfNoEntry: false }) });
  } catch {
    console.error("[reserve] backup visibility", { searchable: false });
  }
}

export function backupActive(probe: (path: string) => boolean = path => !!statSync(path, { throwIfNoEntry: false })) {
  try {
    return probe(directory);
  } catch {
    // 无法检查时仅暂停后台，绝不阻断前台。
    return true;
  }
}

export function inventoryReporter(log: (count: number) => void, now = Date.now) {
  let last: number | undefined;
  let next = 0;
  return (count: number) => {
    const time = now();
    if (last === count && time < next) return;
    log(count);
    last = count;
    next = time + 15 * 60_000;
  };
}
