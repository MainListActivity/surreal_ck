export type SshEndpoint = Readonly<{ host: string; user: string; port: number }>;

export type SshTarget = SshEndpoint & Readonly<{
  agentSocket: string;
  knownHostsPath: string;
  publicKeyPath: string;
}>;

type Step = "cloud-init" | "host-preflight" | "revoke-order-key" | "prepare-host" | "prepare-hook" | "check-artifact" | "transfer-artifact"
  | "install-stack" | "upgrade-stack" | "upgrade-status" | "close-upgrade-ssh";
type Result = "completed" | "timeout" | "ssh-failed" | "auth-rejected" | "command-failed" | "invalid-output";

export type SshAudit = Readonly<{
  step: Step;
  attempt: number;
  result: Result;
  durationMs: number;
}>;

export class DeliveryError extends Error {}

export function assertSshPath(path: string): void {
  // OpenSSH 对配置中的路径再做引号解析、环境变量和 % token 展开。
  if (/["\\%$\r\n]/u.test(path) || path.includes("\0")) {
    throw new DeliveryError("订单 SSH 路径含 OpenSSH 配置保留字符。");
  }
}

const transportError = {
  timeout: "SSH 操作超时。",
  "ssh-failed": "SSH 会话失败。请核对主机公钥、网络、用户名和订单密钥的 agent 状态。",
  "auth-rejected": "主机拒绝了订单 SSH 公钥。",
  "command-failed": "远端命令执行失败。",
  "invalid-output": "远端响应不符合交付协议。",
} as const;

export function quoteShell(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function sshArgs(target: SshTarget, publicKeyBlob?: string, remote?: readonly string[]): string[] {
  assertSshPath(target.knownHostsPath);
  assertSshPath(target.agentSocket);
  assertSshPath(target.publicKeyPath);
  if (publicKeyBlob !== undefined && !/^[A-Za-z0-9+/]{68}$/u.test(publicKeyBlob)) {
    throw new DeliveryError("订单公钥格式无效。");
  }
  return [
    "ssh", "-F", "/dev/null", "-T", "-e", "none",
    "-o", "BatchMode=yes",
    "-o", "PreferredAuthentications=publickey",
    "-o", "IdentitiesOnly=yes",
    "-o", `IdentityAgent="${target.agentSocket}"`,
    "-o", "StrictHostKeyChecking=yes",
    "-o", "GlobalKnownHostsFile=/dev/null",
    "-o", `UserKnownHostsFile="${target.knownHostsPath}"`,
    "-o", "UpdateHostKeys=no",
    "-o", "ClearAllForwardings=yes",
    "-o", "ForwardAgent=no",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=5",
    "-o", "ServerAliveCountMax=3",
    "-i", target.publicKeyPath,
    "-p", String(target.port), "-l", target.user, "--", target.host,
    ...(remote ? remote.map(quoteShell) : ["bash", "-s", "--", ...(publicKeyBlob === undefined ? [] : [publicKeyBlob])]),
  ];
}

type SshExecution = { result: Exclude<Result, "completed"> } | { result: "completed"; output: string };

export async function executeSsh(args: string[], input: string | Bun.BunFile, timeoutMs: number, signal?: AbortSignal): Promise<SshExecution> {
  signal?.throwIfAborted();
  const child = Bun.spawn(args, {
    stdin: typeof input === "string" ? new TextEncoder().encode(input) : input,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  const stop = () => child.kill("SIGKILL");
  signal?.addEventListener("abort", stop, { once: true });

  const maxBytes = 4096;
  const output = Buffer.alloc(maxBytes);
  let size = 0;
  const reader = child.stdout.getReader();
  const authRejection = (async () => {
    const buffer = Buffer.alloc(1024);
    let length = 0;
    for await (const chunk of child.stderr) {
      if (length + chunk.length <= buffer.length) buffer.set(chunk, length);
      length += chunk.length;
    }
    return length <= buffer.length && /^[^\s]+: Permission denied \(publickey(?:,[a-z-]+)*\)\.\r?\n$/u
      .test(buffer.toString("utf8", 0, length));
  })().catch(() => false);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > maxBytes) {
        child.kill("SIGKILL");
        await child.exited;
        return { result: "invalid-output" };
      }
      output.set(value, size);
      size += value.length;
    }
    const status = await child.exited;
    signal?.throwIfAborted();
    if (timedOut) return { result: "timeout" };
    if (status === 255) return { result: await authRejection ? "auth-rejected" : "ssh-failed" };
    if (status !== 0) return { result: "command-failed" };
    return { result: "completed", output: output.toString("utf8", 0, size) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    await reader.cancel();
  }
}

export async function runSsh<T>(input: {
  target: SshTarget;
  step: Step;
  script: string | Bun.BunFile;
  publicKeyBlob?: string;
  remote?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  acceptAuthRejected?: T;
  parse(output: string): T | undefined;
  audit: SshAudit[];
}, execute = executeSsh): Promise<T> {
  const args = sshArgs(input.target, input.publicKeyBlob, input.remote);
  // 预检可无副作用地重跑。吊销后可能已失去访问，断线时交由客户核对。
  const attempts = input.step === "host-preflight" || input.step === "check-artifact" ? 3 : 1;
  for (let attempt = 1; ; attempt++) {
    const started = performance.now();
    const execution = await execute(args, input.script, input.timeoutMs ?? 25_000, input.signal);
    const parsed = execution.result === "completed" ? input.parse(execution.output) : undefined;
    const result = execution.result === "completed" && parsed === undefined ? "invalid-output" : execution.result;
    input.audit.push({ step: input.step, attempt, result, durationMs: Math.round(performance.now() - started) });
    if (result === "completed" && parsed !== undefined) return parsed;
    if (result === "auth-rejected" && input.acceptAuthRejected !== undefined) return input.acceptAuthRejected;
    if ((result === "ssh-failed" || result === "auth-rejected" || result === "timeout") && attempt < attempts) {
      await Bun.sleep(250 * attempt);
      continue;
    }
    const message = result === "completed" ? transportError["invalid-output"] : transportError[result];
    throw new DeliveryError(input.step === "revoke-order-key" ? `${message} 请通过客户自己的 SSH 通道核对公钥状态。` : `步骤 ${input.step}。${message}`);
  }
}
