import { statSync } from "node:fs";

// v4 的 oneshot 单元从启动到退出持有第一个 RuntimeDirectory。
// measure 必须经同样的 systemd-run 包装，不能用预计时间或进程名代替信号。
const paths = ["/run/surreal-ck-backup", "/run/surreal-ck-backup-measure"];
export function backupActive(probe: (path: string) => boolean = path => !!statSync(path, { throwIfNoEntry: false })) {
  try {
    return paths.some(probe);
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
