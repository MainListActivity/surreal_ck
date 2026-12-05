import { spawn } from "node:child_process";
import { z } from "zod";
import { apiFailure, type Env } from "./types";

type Command = {
  argv: [string, ...string[]];
  env: Env;
  cwd?: string;
  signal: AbortSignal;
  timeoutMs?: number;
};
type CommandResult = { code: number; stdout: string; stderr: string };

export type CloudIO = {
  command(command: Command): Promise<CommandResult>;
  fetch(input: string | URL, init?: RequestInit): Promise<Response>;
  audit?: (event: { operation: string; ok: boolean; durationMs: number }) => void;
};

const maxOutput = 32 * 1024 * 1024;

async function command(input: Command): Promise<CommandResult> {
  input.signal.throwIfAborted();
  const [program, ...args] = input.argv;
  const child = spawn(program, args, {
    env: input.env, cwd: input.cwd, stdio: ["ignore", "pipe", "pipe"], detached: true,
  });
  const stop = () => {
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* 进程已退出 */ }
    }
  };
  const timer = setTimeout(stop, input.timeoutMs ?? 45_000);
  input.signal.addEventListener("abort", stop, { once: true });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let size = 0;
  const collect = (target: Buffer[]) => (chunk: Buffer) => {
    size += chunk.byteLength;
    if (size > maxOutput) stop();
    else target.push(chunk);
  };
  child.stdout.on("data", collect(stdout));
  child.stderr.on("data", collect(stderr));
  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.once("error", () => reject(new Error("云工具启动失败")));
      child.once("close", (status) => resolve(status ?? -1));
    });
    input.signal.throwIfAborted();
    return { code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener("abort", stop);
  }
}

export function createCloudIO(audit?: CloudIO["audit"]): CloudIO {
  return { command, fetch, audit };
}

export function baseEnv(): Env {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LC_ALL: "C",
  };
}

export async function audited<T>(io: CloudIO, operation: string, run: () => Promise<T>): Promise<T> {
  const start = performance.now();
  let ok = false;
  try {
    const result = await run();
    ok = true;
    return result;
  } finally {
    io.audit?.({ operation, ok, durationMs: Math.round(performance.now() - start) });
  }
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly retryable = false) {
    super("云接口返回失败");
  }
}

export async function request(io: CloudIO, operation: string, url: string | URL, signal: AbortSignal, init?: RequestInit) {
  return audited(io, operation, async () => {
    const response = await io.fetch(url, {
      ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ApiError(response.status, [409, 429, 500, 502, 503, 504].includes(response.status));
    }
    return response;
  });
}

export function json<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) apiFailure();
  return parsed.data;
}

export function decodeJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return apiFailure();
  }
}

export async function notFound<T>(read: Promise<T>): Promise<T | undefined> {
  return read.catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  });
}

export const id = z.string().min(1).max(512);
export const pageToken = z.string().min(1).max(4096);
