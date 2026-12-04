const rejectedChecks = {
  os: "操作系统须为 Ubuntu 22.04 / 24.04 或 Debian 12。",
  arch: "CPU 架构须为 amd64 或 arm64。",
  kernel: "Linux 内核须为 5.15 或更新版本。",
  cpu: "须至少有 4 个可用的 vCPU。",
  memory: "须至少有 7 GiB 可见内存。",
  disk: "根文件系统须至少有 80 GiB 可用磁盘空间。",
  clock: "系统须已完成网络时间同步。",
  sudo: "SSH 用户须能通过 sudo -n 执行交付所需的主机操作。",
} as const;

export type Preflight =
  | { status: "ready"; os: "ubuntu" | "debian"; version: "22.04" | "24.04" | "12"; arch: "amd64" | "arm64" }
  | { status: "rejected"; reason: string };

export const preflightScript = Bun.file(new URL("../scripts/preflight.sh", import.meta.url));

export function parsePreflight(output: string): Preflight | undefined {
  const accepted = /^SCK_PREFLIGHT_V1 (ubuntu (?:22\.04|24\.04)|debian 12) (amd64|arm64)\n$/u.exec(output);
  if (accepted) {
    const arch = accepted[2] === "amd64" ? "amd64" : "arm64";
    return accepted[1] === "debian 12"
      ? { status: "ready", os: "debian", version: "12", arch }
      : { status: "ready", os: "ubuntu", version: accepted[1] === "ubuntu 22.04" ? "22.04" : "24.04", arch };
  }

  const check = /^SCK_PREFLIGHT_V1 reject ([a-z]+)\n$/u.exec(output)?.[1];
  if (check && Object.hasOwn(rejectedChecks, check)) {
    return { status: "rejected", reason: rejectedChecks[check as keyof typeof rejectedChecks] };
  }
}
