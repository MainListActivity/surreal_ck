import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { parsePreflight } from "./preflight";
import { executeSsh, runSsh, sshArgs } from "./ssh";
import type { SshAudit, SshTarget } from "./ssh";

const target: SshTarget = {
  host: "customer.example", port: 2222, user: "ubuntu", agentSocket: "/tmp/order/agent",
  knownHostsPath: "/tmp/order state/known_hosts", publicKeyPath: "/tmp/order state/id_ed25519.pub",
};

test("SSH 只使用订单的主机公钥和用户公钥，禁用转发", () => {
  const args = sshArgs(target);
  expect(args).toContain("StrictHostKeyChecking=yes");
  expect(args).toContain(`UserKnownHostsFile="${target.knownHostsPath}"`);
  expect(args).toContain("GlobalKnownHostsFile=/dev/null");
  expect(args).toContain("IdentitiesOnly=yes");
  expect(args).toContain("ForwardAgent=no");
  expect(args).toContain("ClearAllForwardings=yes");
  expect(args.slice(-5)).toEqual(["--", target.host, "bash", "-s", "--"]);
  expect(() => sshArgs(target, "$(command)")).toThrow("订单公钥格式无效");
  expect(() => sshArgs({ ...target, knownHostsPath: "/tmp/%h" })).toThrow("路径含 OpenSSH 配置保留字符");
});

test("执行器停止超时和输出过量的进程", async () => {
  const timeout = await executeSsh([process.execPath, "-e", "setInterval(() => {}, 1000)"], "", 80);
  expect(timeout).toEqual({ result: "timeout" });
  const tooLong = await executeSsh([process.execPath, "-e", "process.stdout.write('z'.repeat(5000))"], "", 2_000);
  expect(tooLong).toEqual({ result: "invalid-output" });
});

test("只对无副作用的 SSH 预检自动重连", async () => {
  const audit: SshAudit[] = [];
  let attempts = 0;
  const result = await runSsh({ target, step: "host-preflight", script: "", parse: parsePreflight, audit }, async () => {
    attempts++;
    return attempts === 1 ? { result: "ssh-failed" } : { result: "completed", output: "SCK_PREFLIGHT_V1 ubuntu 24.04 amd64\n" };
  });
  expect(result).toEqual({ status: "ready", os: "ubuntu", version: "24.04", arch: "amd64" });
  expect(audit.map(({ attempt, result }) => ({ attempt, result }))).toEqual([
    { attempt: 1, result: "ssh-failed" }, { attempt: 2, result: "completed" },
  ]);

  const revokeAudit: SshAudit[] = [];
  await expect(runSsh({ target, step: "revoke-order-key", script: "", parse: parsePreflight, audit: revokeAudit }, async () => (
    { result: "ssh-failed" }
  ))).rejects.toThrow("客户自己的 SSH 通道");
  expect(revokeAudit).toHaveLength(1);
});

test("上一跳输出的任意内容不会出现在审计或异常里", async () => {
  const sensitive = randomUUID();
  const audit: SshAudit[] = [];
  const execution = await executeSsh([process.execPath, "-e", "console.error(await Bun.stdin.text()); process.exit(12)"], sensitive, 2_000);
  expect(execution).toEqual({ result: "command-failed" });
  await expect(runSsh({ target, step: "host-preflight", script: "", parse: parsePreflight, audit }, async () => (
    { result: "completed", output: `SCK_PREFLIGHT_V1 reject ${sensitive}\n` }
  ))).rejects.toThrow(/^步骤 host-preflight。远端响应不符合交付协议。$/u);
  expect(JSON.stringify(audit)).not.toContain(sensitive);
  expect(audit).toHaveLength(1);
  expect(audit[0]?.result).toBe("invalid-output");
});
