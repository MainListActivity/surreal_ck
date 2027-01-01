export type ExitRequest = {
  endpoint: string;
  db: string;
  token: string;
  room: string;
  join: string;
};

export const LEAVE_QUERY = "RETURN fn::meeting_leave($room, $join_id)";

// 复用本人 RECORD 权限和固定的离会函数。关闭页面时不能再异步换票。
export const PAGE_QUERY = "RETURN fn::meeting_call('page', $input)";
export type PageAction = "bind" | "cancel" | "close" | "leave";
export function pageBindings(request: ExitRequest, page: string, action: PageAction, previous = "") {
  return { input: { room: request.room, join_id: request.join, action, page, previous } };
}

export async function releaseSeat(request: ExitRequest, page?: string, action: PageAction = "leave", previous = ""): Promise<boolean> {
  const { endpoint, db, token, room, join } = request;
  const url = new URL(endpoint);
  if (url.protocol === "wss:") url.protocol = "https:";
  if (url.protocol === "ws:") url.protocol = "http:";
  url.pathname = url.pathname.replace(/(?:\/rpc)?\/?$/, "/rpc");
  url.search = "";
  const response = await fetch(url, {
    method: "POST", keepalive: true, redirect: "error", credentials: "omit",
    // POST 每次都要送达。沿用默认缓存模式，允许 Chrome 复用 bind 时的 CORS 预检。
    // no-store 会在关窗时重新发 OPTIONS，最后一个进程可能在 POST 发出前退出。
    referrerPolicy: "no-referrer",
    headers: {
      Authorization: `Bearer ${token}`, "surreal-ns": "main", "surreal-db": db,
      "Content-Type": "application/json", Accept: "application/json",
    },
    body: JSON.stringify({ id: 1, method: "query", params: page
      ? [PAGE_QUERY, pageBindings(request, page, action, previous)]
      : [LEAVE_QUERY, { room, join_id: join }] }),
  });
  if (!response.ok) throw new Error();
  const reply: { result?: { status: string; result?: unknown }[] } = await response.json();
  if (reply.result?.[0]?.status !== "OK") throw new Error();
  return !page || reply.result[0].result === true;
}

/** 仅托管站点的关页意向由同源边缘任务收尾。刷新撤回仍直接使用本人连接。 */
export async function closeMeetingPage(request: ExitRequest, page: string): Promise<void> {
  const { token, db, room, join } = request;
  const response = await fetch("/api/meeting/page-close", {
    method: "POST", keepalive: true, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ db, room, join, page }),
  });
  if (response.status !== 204) throw new Error("meeting-close-unconfirmed");
}
