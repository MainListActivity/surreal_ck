import { expect, test } from "bun:test";
import { Hono } from "hono";
import { handleError } from "../middleware/error";
import { bridgeReadonlyGate } from "./bridge-gate";

function appWith(readonly: boolean, allow: (method: string, path: string) => boolean = () => false) {
  const app = new Hono();
  // 闸后埋一个计数器：任何穿透闸的请求都会留下痕迹——验证 503 排在副作用之前。
  let reached = 0;
  app.onError(handleError);
  app.use("*", bridgeReadonlyGate(() => readonly, allow));
  app.post("/x/control", (c) => { reached++; return c.json({ ok: true }); });
  app.get("/x/read", (c) => { reached++; return c.json({ ok: true }); });
  return { app, reached: () => reached };
}

const post = (path: string) => new Request(`http://t${path}`, { method: "POST" });

test("桥接只读：控制写一律 503 且不触及后续处理器，只读与放行清单可服务", async () => {
  const { app, reached } = appWith(true, (method, path) => method === "POST" && path === "/x/lease");
  // 控制写（踢人/撤权/结束/录制/准入的任意形态）：503 且处理器未被执行——副作用零发生。
  const blocked = await app.request(post("/x/control"));
  expect(blocked.status).toBe(503);
  expect((await blocked.json() as { error?: { code?: string } }).error?.code).toBe("meeting-sfu-readonly");
  expect(reached()).toBe(0);
  // GET 只读放行。
  const read = await app.request("http://t/x/read");
  expect(read.status).toBe(200);
  expect(reached()).toBe(1);
});

test("放行清单精确匹配：续租/信令类 POST 可服务，其余 POST/PUT/DELETE 全拦", async () => {
  const { app, reached } = appWith(true, (method, path) => method === "POST" && path === "/x/control");
  const allowed = await app.request(post("/x/control"));
  expect(allowed.status).toBe(200);
  expect(reached()).toBe(1);
  for (const method of ["PUT", "DELETE", "PATCH"]) {
    const res = await app.request(new Request("http://t/x/control", { method }));
    expect(res.status).toBe(503);
  }
  expect(reached()).toBe(1);
});

test("可写进程不受闸影响：一切方法正常穿透", async () => {
  const { app, reached } = appWith(false);
  const res = await app.request(post("/x/control"));
  expect(res.status).toBe(200);
  expect(reached()).toBe(1);
});
