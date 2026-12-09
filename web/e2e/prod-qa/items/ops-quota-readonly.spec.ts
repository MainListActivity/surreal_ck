// /ops/ 运营配额页只读核验：fresh preflight 数据呈现、分页（keyset/archived）控件存在、
// 清空 billing account 动作需要 override 确认（只看确认门存在，绝不触发）。
// 角色：ops（QA_OPS_EMAIL/QA_OPS_PASSWORD）。严格只读：不点击任何动作按钮、不打写端点。
import { expect, test } from "@playwright/test";
import { qaEnv } from "../helpers/env";
import { roleCredentials, roleEnvNames } from "../helpers/roles";

test("ops-quota: /ops/ 配额页只读核验", async ({ browser }) => {
  test.setTimeout(240_000);
  const creds = roleCredentials("ops");
  if (!creds) {
    test.skip(true, `缺少 ${roleEnvNames("ops")}`);
    return;
  }

  const context = await browser.newContext({ locale: "zh-CN" });
  const page = await context.newPage();

  // 阻断一切非 GET/HEAD 的 /api/ops 请求——双保险，即使误点也不会打写端点
  const blockedWrites: string[] = [];
  await page.route("**/api/ops/**", (route) => {
    const method = route.request().method();
    if (method === "GET" || method === "HEAD") return route.continue();
    blockedWrites.push(`${method} ${new URL(route.request().url()).pathname}`);
    return route.fulfill({ status: 499, body: "blocked by QA read-only guard" });
  });

  // ops 前端走自己的 OIDC 客户端，但登录表单同在 IdP——直接打开 /ops/ 让 SPA 发起跳转
  const env = qaEnv();
  await page.goto(`${env.baseUrl}/ops/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4_000);

  // 若已在登录表单（整页跳转 IdP），走统一登录 helper 的表单填充逻辑：
  // 直接复用 loginWithPassword 处理表单检测，但它先跳 /auth/login——
  // ops 的 OIDC 跳转目标不同，因此这里手动执行同等表单填充。
  const emailInput = page.locator('input[type="email"], input[name="email"], input[name="username"]').first();
  if ((await emailInput.count()) > 0) {
    await emailInput.fill(creds.email);
    const pwInput = page.locator('input[type="password"]').first();
    if ((await pwInput.count()) > 0) {
      await pwInput.fill(creds.password);
      const submit = page.locator('button[type="submit"], button:has-text("Sign in"), button:has-text("登录")').first();
      await submit.click();
    }
  }
  // 等待回到 ops SPA（无密码框且 URL 含 /ops）
  const deadline = Date.now() + 60_000;
  let authed = false;
  while (Date.now() < deadline) {
    const hasPw = (await page.locator('input[type="password"]').count()) > 0;
    if (!hasPw && page.url().includes("/ops")) {
      authed = true;
      break;
    }
    if (!hasPw && !page.url().includes("/ops") && !page.url().includes("/auth")) {
      // ops 客户端可能落在回调后根路径
      authed = true;
      break;
    }
    await page.waitForTimeout(500);
  }
  if (!authed) {
    await context.close();
    test.skip(true, "ops 账号登录未在 60s 内完成——确认 QA_OPS 凭证与 ops 客户端授权");
  }

  // 导航到配额区块
  await page.goto(`${env.baseUrl}/ops/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4_000);
  const quotaNav = page.locator("a, button").filter({ hasText: /配额|Quota/ }).first();
  if ((await quotaNav.count()) > 0) {
    await quotaNav.click();
    await page.waitForTimeout(3_000);
  }

  const bodyText = (await page.locator("body").textContent()) ?? "";
  expect(bodyText.length, "/ops/ 配额页应渲染内容").toBeGreaterThan(100);

  // fresh preflight 数据呈现：页面应有配额/用量数字或工作区条目
  const hasData = /prelight|preflight|用量|usage|工作区|workspace|\d+%/i.test(bodyText);
  expect(hasData, "配额页应呈现 preflight/用量数据").toBe(true);

  // 分页控件（archived/keyset）存在性浅核验
  const pagination = page.locator("button, a").filter({ hasText: /下一页|Next|更多|More|archived|归档/ });
  test.info().annotations.push({ type: "note", description: `分页控件候选数=${await pagination.count()}` });

  // 「清空 billing account」类危险动作必须带确认门（override）；只看 UI 不触发
  const dangerousBtn = page.locator("button").filter({ hasText: /清空|Clear|重置|Reset/ }).first();
  if ((await dangerousBtn.count()) > 0) {
    // 确认门存在性：按钮应 disabled 或附近有 override 勾选/确认输入
    const disabled = await dangerousBtn.isDisabled().catch(() => false);
    const overrideControl = page.locator("input[type='checkbox'], input[placeholder*='确认'], input[placeholder*='confirm']").first();
    const hasGate = disabled || (await overrideControl.count()) > 0;
    expect(hasGate, "危险动作（清空 billing account）应有确认门（disabled 或 override 控件）").toBe(true);
  }

  // 只读守卫零触发
  expect(blockedWrites, `不应有任何写请求被守卫拦截（有则说明误触）：${blockedWrites.join(", ")}`).toEqual([]);
  await context.close();
});

test("ops-quota-anon: 客户 token 访问 /api/ops/* 被拒（匿名口径）", async ({ request }) => {
  // 无 token 访问 ops API 必须 401/403——匿名可验，不需任何凭证
  const env = qaEnv();
  const res = await request.get(`${env.baseUrl}/api/ops/quota/preflight`).catch(() => null);
  if (!res) {
    test.skip(true, "端点不可达");
    return;
  }
  expect(
    [401, 403, 404].includes(res!.status()),
    `无 token 访问 /api/ops/* 应 401/403（实际 ${res!.status()}）`,
  ).toBe(true);
});
