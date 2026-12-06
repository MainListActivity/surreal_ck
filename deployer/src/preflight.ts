import { hostScript } from "./host-ssh";

const rejectedChecks = {
  os: "操作系统须为 Ubuntu 22.04 / 24.04、Debian 12 或 RHEL 9 / Rocky Linux 9 / AlmaLinux 9。",
  arch: "CPU 架构须为 amd64 或 arm64。",
  kernel: "Ubuntu / Debian 的 Linux 内核须为 5.15 或更新版本，RHEL 系 9 支持发行版的 5.14 内核。",
  cpu: "须至少有 4 个可用的 vCPU。",
  memory: "须至少有 7 GiB 可见内存。",
  disk: "根文件系统须至少有 80 GiB 可用磁盘空间。",
  clock: "系统须已完成网络时间同步。",
  sudo: "SSH 用户须能通过 sudo -n 执行交付所需的主机操作。",
} as const;

const el9 = /^9(?:\.\d+)?$/u;
const supportedVersions = { ubuntu: /^(?:22\.04|24\.04)$/u, debian: /^12$/u, rhel: el9, rocky: el9, almalinux: el9 };
type HostOs = keyof typeof supportedVersions;
export type ContainerRuntime = "docker" | "podman";
export type Preflight =
  | { status: "ready"; os: HostOs; version: string; arch: "amd64" | "arm64" }
  | { status: "rejected"; reason: string };

export async function preflightScript() {
  return (await Promise.all([hostScript("platform.sh"), hostScript("preflight.sh")])).join("\n");
}

export function runtimeFor(os: HostOs): ContainerRuntime {
  return os === "ubuntu" || os === "debian" ? "docker" : "podman";
}

export function parsePreflight(output: string): Preflight | undefined {
  const accepted = /^SCK_PREFLIGHT_V1 ([a-z]+) ([\d.]+) (amd64|arm64)\n$/u.exec(output);
  if (accepted && Object.hasOwn(supportedVersions, accepted[1]!)) {
    const os = accepted[1] as HostOs;
    const version = accepted[2]!;
    if (supportedVersions[os].test(version)) return { status: "ready", os, version, arch: accepted[3] === "amd64" ? "amd64" : "arm64" };
  }

  const check = /^SCK_PREFLIGHT_V1 reject ([a-z]+)\n$/u.exec(output)?.[1];
  if (check && Object.hasOwn(rejectedChecks, check)) {
    return { status: "rejected", reason: rejectedChecks[check as keyof typeof rejectedChecks] };
  }
}
