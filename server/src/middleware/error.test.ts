import { afterEach, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { HttpError } from "../http-error";
import type { AppBindings } from "../hono-types";
import { handleError } from "./error";

const spies: { mockRestore(): void }[] = [];
function spyConsole(method: "warn" | "error") {
  const spy = spyOn(console, method).mockImplementation(() => undefined);
  spies.push(spy);
  return spy;
}
afterEach(() => {
  while (spies.length) spies.pop()?.mockRestore();
});

function appThrowing(error: Error, path: string) {
  return new Hono<AppBindings>().onError(handleError)
    .get(path, () => { throw error; })
    .post(path, () => { throw error; });
}

test("预期 4xx HttpError 降级为 warn 单行、不带堆栈", async () => {
  const warn = spyConsole("warn");
  const error = spyConsole("error");
  const app = appThrowing(new HttpError(401, "oidc-missing", "Missing bearer token"), "/api/ops/mcp");
  const response = await app.request("/api/ops/mcp");
  expect(response.status).toBe(401);
  expect(error).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledTimes(1);
  const [line] = warn.mock.calls[0] as [string];
  expect(line).toMatch(/^\[http\] client error \{/u);
  const record = JSON.parse(line.slice("[http] client error ".length)) as Record<string, unknown>;
  expect(record.status).toBe(401);
  expect(record.code).toBe("oidc-missing");
  expect(record.stack).toBeUndefined();
  // 单行：JSON 内不得出现未转义的物理换行
  expect(line).not.toContain("\n");
});

test("相同 4xx 在 60 秒窗口内去重合并", async () => {
  const warn = spyConsole("warn");
  spyConsole("error");
  const app = appThrowing(new HttpError(401, "oidc-missing", "Missing bearer token"), "/api/ops/dedupe");
  for (let index = 0; index < 3; index += 1) {
    await app.request("/api/ops/dedupe");
  }
  expect(warn).toHaveBeenCalledTimes(1);
});

test("窗口内重复 4xx 合并计数：下一条日志带 suppressed", async () => {
  const warn = spyConsole("warn");
  spyConsole("error");
  const app = appThrowing(new HttpError(401, "oidc-missing", "Missing bearer token"), "/api/ops/counted");
  for (let index = 0; index < 3; index += 1) {
    await app.request("/api/ops/counted");
  }
  expect(warn).toHaveBeenCalledTimes(1);
  // 窗口过期后再次发生：日志行携带此前合并的 suppressed 计数
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
  spies.push(clock);
  await app.request("/api/ops/counted");
  expect(warn).toHaveBeenCalledTimes(2);
  const [line] = warn.mock.calls[1] as [string];
  const record = JSON.parse(line.slice("[http] client error ".length)) as Record<string, unknown>;
  expect(record.suppressed).toBe(2);
});

test("不同 code 的 4xx 不被错误合并", async () => {
  const warn = spyConsole("warn");
  spyConsole("error");
  let failure: HttpError = new HttpError(401, "oidc-missing", "Missing bearer token");
  const app = new Hono<AppBindings>().onError(handleError).get("/api/ops/distinct", () => { throw failure; });
  await app.request("/api/ops/distinct");
  failure = new HttpError(403, "oidc-forbidden", "forbidden");
  await app.request("/api/ops/distinct");
  expect(warn).toHaveBeenCalledTimes(2);
});

test("5xx 与非 HttpError 仍按 error 级别记录堆栈", async () => {
  const warn = spyConsole("warn");
  const error = spyConsole("error");
  const app = appThrowing(new Error("database exploded"), "/api/ops/boom");
  const response = await app.request("/api/ops/boom");
  expect(response.status).toBe(500);
  expect(error).toHaveBeenCalledTimes(1);
  const [line] = error.mock.calls[0] as [string];
  expect(line).toMatch(/^\[http\] unhandled error \{/u);
  expect(line).not.toContain("\n");
  const record = JSON.parse(line.slice("[http] unhandled error ".length)) as Record<string, unknown>;
  expect(record.stack).toContain("database exploded");
  expect(warn).not.toHaveBeenCalled();
});

test("HttpError 5xx 重复出现不去重", async () => {
  const warn = spyConsole("warn");
  const error = spyConsole("error");
  const app = appThrowing(new HttpError(503, "upstream-down", "上游不可用"), "/api/ops/upstream");
  await app.request("/api/ops/upstream");
  await app.request("/api/ops/upstream");
  expect(error).toHaveBeenCalledTimes(2);
  expect(warn).not.toHaveBeenCalled();
});

test("token exchange logs never serialize raw errors or unrecognized diagnostic data", async () => {
  const log = spyConsole("error");
  for (const err of [
    new HttpError(502, "oidc-token-exchange-failed", "synthetic-sensitive", {
      reason: "synthetic-sensitive", upstreamStatus: "synthetic-sensitive", body: "synthetic-sensitive",
    }),
    new Error("synthetic-sensitive"),
  ]) {
    await appThrowing(err, "/api/auth/token").request("/api/auth/token?code=synthetic-sensitive", { method:"POST" });
  }
  expect(log.mock.calls).toEqual([
    ['[http] unhandled error {"method":"POST","path":"/api/auth/token","status":502,"code":"oidc-token-exchange-failed","reason":"unknown","upstreamStatus":null}'],
    ['[http] unhandled error {"method":"POST","path":"/api/auth/token","status":500,"code":"internal","reason":"unknown","upstreamStatus":null}'],
  ]);
});
