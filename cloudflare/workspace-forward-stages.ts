// 七日诊断窗，只存分钟×固定路由×阶段×时长档。三个计数来自同一次抽样，不设请求 ID。
import type { WorkspaceRoute } from "@surreal-ck/shared/workspace-request-observation";
import type { Env } from "./edge-proxy";

export const FORWARD_SAMPLE_START = Date.UTC(2026, 11, 18);
export const FORWARD_SAMPLE_END = Date.UTC(2026, 11, 25);
let budget = { minute: -1, n: 0 };
export function forwardDurationBand(ms: number) {
  return ms <= 10 ? "le10ms" : ms <= 100 ? "le100ms" : ms <= 500 ? "le500ms" : ms <= 1000 ? "le1s" : ms <= 2500 ? "le2_5s" : ms <= 5000 ? "le5s" : ms <= 15000 ? "le15s" : "gt15s";
}
export function sampleWorkspaceForward(route: WorkspaceRoute, env: Env, ctx: { waitUntil(p: Promise<unknown>): void } | undefined, entered: number, draw = Math.random) {
  if (!ctx || !env.RUM_D1 || entered < FORWARD_SAMPLE_START || entered >= FORWARD_SAMPLE_END || draw() >= .25) return;
  const minute = Math.floor(entered / 60000);
  if (budget.minute !== minute) budget = { minute, n: 0 };
  if (budget.n >= 2) return;
  budget.n++;
  // 原请求绝不 await 限频或 D1；同一个许可用于所有阶段，失败不影响、不重试。
  const admitted = Promise.resolve().then(() => env.PUBLIC_ENTRY_LIMIT.limit({ key: "rum:workspace_forward_stage" }))
    .then(r => r.success, () => false);
  const write = (stage: "entered" | "upstream_fetch_called" | "upstream_headers" | "upstream_failed", band: string) => {
    const task = admitted.then(async ok => {
      if (!ok) return;
      await env.RUM_D1!.prepare("INSERT INTO workspace_forward_stages(minute_ts,route,stage,band,n) VALUES(?,?,?,?,1) ON CONFLICT(minute_ts,route,stage,band) DO UPDATE SET n=n+1")
        .bind(minute * 60000, route, stage, band).run();
    }).catch(() => {}); // 早期也可能被平台丢弃；不是可靠投递或 499 账本
    try { ctx.waitUntil(task); } catch { /* 不中断代理 */ }
  };
  write("entered", "point");
  let forward: number | undefined, done = false;
  return {
    forward(t: number) { if (forward !== undefined) return; forward = t; write("upstream_fetch_called", forwardDurationBand(Math.max(0, t - entered))); },
    finish(stage: "upstream_headers" | "upstream_failed", t: number) { if (done || forward === undefined) return; done = true; write(stage, forwardDurationBand(Math.max(0, t - forward))); },
  };
}
