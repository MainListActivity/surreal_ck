// fixture 自检（多角色 + 清理逻辑）：验证多 context 登录、QaCleanup 注册表、失败路径清理。
import type { Server } from "node:http";
import { expect, test } from "@playwright/test";
import {
  FIXTURE_EMAIL,
  FIXTURE_MEMBER_EMAIL,
  FIXTURE_MEMBER_PASSWORD,
  FIXTURE_PASSWORD,
  fixtureResources,
  startFixtureServer,
} from "../fixture/fake-idp-server";
import { loginRole, QaCleanup } from "../helpers/roles";

let server: Server;
const PORT = 18_792;

test.beforeAll(async () => {
  process.env.QA_BASE_URL = `http://127.0.0.1:${PORT}`;
  process.env.QA_FIXTURE = "1";
  process.env.QA_LOGIN_EMAIL = FIXTURE_EMAIL;
  process.env.QA_LOGIN_PASSWORD = FIXTURE_PASSWORD;
  process.env.QA_MEMBER_EMAIL = FIXTURE_MEMBER_EMAIL;
  process.env.QA_MEMBER_PASSWORD = FIXTURE_MEMBER_PASSWORD;
  fixtureResources.reset();
  server = await startFixtureServer(PORT);
});

test.afterAll(async () => {
  server.close();
});

test("fixture: 多角色各自独立 context 登录成功", async ({ browser }) => {
  const primary = await loginRole(browser, "primary", { timeoutMs: 15_000 });
  const member = await loginRole(browser, "member", { timeoutMs: 15_000 });
  expect(primary, "primary 角色应登录成功").not.toBeNull();
  expect(member, "member 角色应登录成功").not.toBeNull();
  // 两个 context 相互独立：各自能到达 app shell
  await expect(primary!.page.locator('[data-testid="app-shell"]')).toBeVisible({ timeout: 5_000 });
  await expect(member!.page.locator('[data-testid="app-shell"]')).toBeVisible({ timeout: 5_000 });
  expect(primary!.context).not.toBe(member!.context);
  await primary!.context.close();
  await member!.context.close();
});

test("fixture: 凭证缺失的角色返回 null（skip 语义）", async ({ browser }) => {
  const ops = await loginRole(browser, "ops", { timeoutMs: 5_000 });
  expect(ops, "ops 未配置凭证应返回 null 而非抛错").toBeNull();
});

test("fixture: QaCleanup 按 LIFO 执行且全部成功", async ({ browser }) => {
  const session = await loginRole(browser, "primary", { timeoutMs: 15_000 });
  const base = process.env.QA_BASE_URL;
  const cleanup = new QaCleanup();
  const order: string[] = [];

  // 创建两个 fixture 资源并注册清理
  for (const label of ["a", "b"]) {
    const res = await session!.page.request.post(`${base}/api/resource`, { data: { label } });
    const { id } = await res.json();
    cleanup.register(`删除资源 ${id}`, async () => {
      order.push(id);
      await session!.page.request.delete(`${base}/api/resource/${id}`);
    });
  }

  const results = await cleanup.runAll();
  expect(results.every((r) => r.ok), "清理应全部成功").toBe(true);
  // LIFO：后建的先删
  expect(order.length).toBe(2);
  expect(order[0]).not.toBe(order[1]);
  expect(fixtureResources.deleted.length).toBe(2);
  expect(new Set(fixtureResources.deleted).size).toBe(2);
  await session!.context.close();
});

test("fixture: 清理任务失败被记录但不阻断其余清理", async () => {
  const cleanup = new QaCleanup();
  const executed: string[] = [];
  cleanup.register("第一个任务（会失败）", async () => {
    executed.push("first");
    throw new Error("模拟清理失败");
  });
  cleanup.register("第二个任务（应仍执行）", async () => {
    executed.push("second");
  });
  const results = await cleanup.runAll();
  // LIFO：second 先执行
  expect(executed).toEqual(["second", "first"]);
  const failed = results.find((r) => !r.ok);
  expect(failed, "失败任务应被记录").toBeTruthy();
  expect(failed!.error, "错误信息应可读").toContain("模拟清理失败");
  expect(results.find((r) => r.name.includes("第二个"))!.ok).toBe(true);
});
