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

// 记录实际观察到的边沿，便于与主机备份起止、补池开始和 ready 时间对照。
export function backupProbe(stat: (path: string) => boolean, report: (active: boolean) => void) {
  let last = false;
  return (path: string) => {
    const active = stat(path);
    if (last !== active) report(active);
    last = active;
    return active;
  };
}

const probeDirectory = backupProbe(path => !!statSync(path, { throwIfNoEntry: false }),
  active => console.info("[reserve] backup changed", { active }));

export function backupStatus(probe: (path: string) => boolean = probeDirectory) {
  try {
    return probe(directory);
  } catch {
    // 无法检查时仅暂停后台，绝不阻断前台。
    return undefined;
  }
}

export function backupActive(probe?: (path: string) => boolean) {
  return backupStatus(probe) ?? true;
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
