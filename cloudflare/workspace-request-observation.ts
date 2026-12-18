import { isWorkspaceEnd } from "@surreal-ck/shared/workspace-request-observation";
import type { Env } from "./edge-proxy";

// 二次限量：全路由复用现有的 CF 限频绑定；单 isolate 每分钟至多 12 次 D1 upsert。
// 只能写固定枚举的小计，不能由请求提供日期、计数或任意 SQL/字符串。
let budget = { minute: -1, n: 0 };
export async function handleWorkspaceEnd(request: Request, env: Env): Promise<Response> {
  const reply = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "POST") return reply(405);
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  // no-referrer 的同源 POST 在部分浏览器带 Origin:null；必须同时是浏览器的 same-origin Fetch Metadata。
  const same = origin === url.origin || (site === "same-origin" && (origin === null || origin === "null"));
  if (url.search || !same || url.origin !== "https://l.maplayer.top"
    || (site !== null && site !== "same-origin")
    || request.headers.has("authorization") || request.headers.has("cookie")) return reply(403);
  if (request.headers.get("dnt") === "1" || request.headers.get("sec-gpc") === "1" || !env.RUM_D1) return reply(204);
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "text/plain") return reply(415);
  if (Number(request.headers.get("content-length")) > 160) return reply(413);
  const reader = request.body?.getReader();
  if (!reader) return reply(400);
  const buf = new Uint8Array(160);
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || size + value.length > buf.length) { void reader.cancel().catch(() => {}); return reply(413); }
      buf.set(value, size); size += value.length;
    }
    const event: unknown = JSON.parse(new TextDecoder().decode(buf.subarray(0, size)));
    if (!isWorkspaceEnd(event)) return reply(422);
    const minute = Math.floor(Date.now() / 60000);
    if (budget.minute !== minute) budget = { minute, n: 0 };
    if (budget.n >= 12) return reply(429);
    budget.n++;
    try {
      if (!(await env.PUBLIC_ENTRY_LIMIT.limit({ key: "rum:workspace_end" })).success) return reply(429);
      await env.RUM_D1.prepare(
        "INSERT INTO workspace_request_ends(day,route,reason,phase,wait_band,connect_band,start_band,n) VALUES (?,?,?,?,?,?,?,1) ON CONFLICT(day,route,reason,phase,wait_band,connect_band,start_band) DO UPDATE SET n=n+1",
      ).bind(Math.floor(minute / 1440), event.route, event.reason, event.phase, event.wait, event.cn ?? "missing", event.rs ?? "missing").run();
    } catch { return reply(503); } // 计数可能漏记，调用方不重试，也不影响业务。
    return reply(204);
  } catch { return reply(400); } finally { reader.releaseLock(); }
}
