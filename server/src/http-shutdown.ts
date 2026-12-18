import type { ShutdownStage } from "./process-shutdown";

/** 仅关闭当前到 origin 的 HTTP/1.1 连接；响应内容、凭据、业务调用以及重试策略不变。 */
export function closeConnectionAfterResponse(response: Response): Response {
  try {
    response.headers.set("connection", "close");
    return response;
  } catch {
    // fetch()/redirect() 可带有只读 Header guard；保留流，不缓冲或再次执行业务。
    const headers = new Headers(response.headers);
    headers.set("connection", "close");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}

export async function drainServer(server: { stop(force?: boolean): void | Promise<void> }, drainMs: number,
  stage: (name: ShutdownStage) => void): Promise<(() => void) | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failed = false;
  try {
    if (await Promise.race([
      Promise.resolve(server.stop()).then(() => true, (error) => { failed = true; throw error; }),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), drainMs); }),
    ])) return null;
  } finally { clearTimeout(timer); }
  stage("http-force");
  // Bun may keep both stop promises pending for the same in-flight stream.
  // After all resource cleanup, process exit closes any remaining peer socket.
  // A rejection is a shutdown error; mere stream nonsettlement is not.
  try { void Promise.resolve(server.stop(true)).catch(() => { failed = true; }); }
  catch { failed = true; }

  return () => {
    if (failed) {
      stage("http-force");
      throw new Error("Forced HTTP shutdown failed");
    }
    console.warn("[server] shutdown forced in-flight HTTP connections");
  };
}
