// fixture 自检：验证登录 helper、导航与断言失败报错可读性。
// 本地/CI 运行，不需要任何 secret。
import type { Server } from "node:http";
import { expect, test } from "@playwright/test";
import { loginWithPassword } from "../helpers/auth";
import { FIXTURE_EMAIL, FIXTURE_PASSWORD, startFixtureServer } from "../fixture/fake-idp-server";

let server: Server;
const PORT = 18_791;

test.beforeAll(async () => {
  process.env.QA_BASE_URL = `http://127.0.0.1:${PORT}`;
  process.env.QA_FIXTURE = "1";
  server = await startFixtureServer(PORT);
});

test.afterAll(async () => {
  server.close();
});

test("fixture: 正确凭证经 IdP 流程登录成功并回到应用", async ({ page }) => {
  const result = await loginWithPassword(page, FIXTURE_EMAIL, FIXTURE_PASSWORD, { timeoutMs: 15_000 });
  expect(result.ok, `登录应成功：${result.detail}`).toBe(true);
  await expect(page.locator('[data-testid="app-shell"]')).toBeVisible({ timeout: 5_000 });
});

test("fixture: 错误凭证报出可读错误（不含密码）", async ({ page }) => {
  const result = await loginWithPassword(page, FIXTURE_EMAIL, "wrong-password", { timeoutMs: 10_000 });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain("拒绝登录");
  expect(result.detail).not.toContain("wrong-password");
  expect(result.detail).not.toContain(FIXTURE_PASSWORD);
});

test("fixture: 无凭证环境登录表单缺失时报错含诊断信息", async ({ page }) => {
  // 直接访问一个永远不出表单的页面
  await page.route("**/auth/login", (route) =>
    route.fulfill({ body: "<html><body>no form here</body>", contentType: "text/html" }),
  );
  const result = await loginWithPassword(page, FIXTURE_EMAIL, FIXTURE_PASSWORD, { timeoutMs: 3_000 });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain("登录表单未");
  expect(result.detail).toContain("frames=");
});

test("fixture: 断言失败时报错信息可读（playwright expect 示例）", async ({ page }) => {
  await loginWithPassword(page, FIXTURE_EMAIL, FIXTURE_PASSWORD, { timeoutMs: 15_000 });
  // 演示断言失败消息的可读性：断言一个不存在的内容并捕获错误文本
  let message = "";
  try {
    await expect(page.locator('[data-testid="app-shell"]')).toHaveText("不存在的文案", { timeout: 1_000 });
  } catch (error) {
    message = String(error);
  }
  expect(message).toContain("不存在的文案");
  expect(message).toContain("fixture workspace shell");
});
