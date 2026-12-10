import type { Frame, Page } from "@playwright/test";
import { qaEnv } from "./env";

// 通过 IdP 正常登录流程登录。多策略检测登录表单所在的 frame：
// 应用整页跳转到 IdP（signinRedirect）或嵌入 iframe（account switch）。
// 密码只经参数传入，绝不打印或截图。

const EMAIL_SELECTORS = [
  'input[type="email"]',
  'input[name="email"]',
  'input[name="username"]',
  'input[autocomplete="username"]',
  'input[name="login"]',
];
const PASSWORD_SELECTORS = ['input[type="password"]'];
const SUBMIT_SELECTORS = [
  'button[type="submit"]',
  'input[type="submit"]',
  'button:has-text("Sign in")',
  'button:has-text("Log in")',
  'button:has-text("登录")',
  'button:has-text("Continue")',
  'button:has-text("继续")',
];

// 凭证逐键输入而非 fill()：trace 的 action 元数据会记录 fill 的完整 value，
// 逐键输入让完整邮箱/密码字符串不以连续形式出现在 trace 任何文本字段里
//（配合 playwright.config.ts 关闭 trace snapshots——DOM 快照会序列化 input 当前值）。
async function fillSecret(locator: import("@playwright/test").Locator, value: string): Promise<void> {
  await locator.click();
  // 逐字符独立调用：pressSequentially 整串会被 trace 作为单个 type action 的 text 参数完整记录。
  // 逐字符后 trace 里只有单字符 action，完整凭证不以连续形式存在。
  for (const char of value) {
    await locator.pressSequentially(char);
  }
}

// 凭证只填进可信 origin：公开仓库的 QA 凭证若被重定向/嵌入到攻击者控制的页面即泄露。
// 填任何凭证前校验宿主页与目标 frame 的 origin——必须是 https 且在可信主机白名单内，
// 未知即停（含 iframe 与跳转后形态）。可信主机：应用 l.maplayer.top、IdP o.maplayer.top、登录 UI auth.maplayer.top；
// QA_FIXTURE 本地假 IdP（127.0.0.1/localhost）仅在 fixture 模式放行。
const TRUSTED_HOSTS = new Set(["l.maplayer.top", "o.maplayer.top", "www.maplayer.top", "auth.maplayer.top"]);

function isTrustedUrl(rawUrl: string, allowFixture: boolean): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") {
      return allowFixture && url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
    }
    return TRUSTED_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function assertTrustedCredentialTarget(page: Page, frame: Frame): void {
  const allowFixture = process.env.QA_FIXTURE === "1";
  const pageUrl = page.url();
  const frameUrl = frame.url();
  if (!isTrustedUrl(pageUrl, allowFixture)) {
    throw new Error(`凭证填写目标不可信：宿主页 origin 不在白名单（${pageUrl.split("?")[0]}）——停止，不填凭证`);
  }
  if (!isTrustedUrl(frameUrl, allowFixture)) {
    throw new Error(`凭证填写目标不可信：登录框 frame origin 不在白名单（${frameUrl.split("?")[0]}）——停止，不填凭证`);
  }
}

async function findLoginFrame(page: Page): Promise<{ frame: Frame; emailSelector: string } | null> {
  for (const frame of page.frames()) {
    for (const sel of EMAIL_SELECTORS) {
      try {
        if ((await frame.locator(sel).count()) > 0) {
          return { frame, emailSelector: sel };
        }
      } catch {
        // frame 可能在导航中已分离
      }
    }
  }
  return null;
}

export interface LoginResult {
  ok: boolean;
  detail: string;
}

export async function loginWithPassword(
  page: Page,
  email: string,
  password: string,
  opts: { timeoutMs?: number } = {},
): Promise<LoginResult> {
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const env = qaEnv();
  const deadline = Date.now() + timeoutMs;

  await page.goto(`${env.baseUrl}/auth/login`, { waitUntil: "domcontentloaded" });

  // 等待登录表单出现：整页跳转 IdP 或嵌入 iframe。轮询直到出现或超时。
  let target: { frame: Frame; emailSelector: string } | null = null;
  while (Date.now() < deadline) {
    target = await findLoginFrame(page);
    if (target) break;
    await page.waitForTimeout(500);
  }
  if (!target) {
    const urls = page.frames().map((f) => f.url());
    return {
      ok: false,
      detail: `登录表单未在 ${timeoutMs}ms 内出现。frames=${JSON.stringify(urls)}（不含凭证信息）`,
    };
  }

  const { frame } = target;
  assertTrustedCredentialTarget(page, frame);
  await fillSecret(frame.locator(target.emailSelector).first(), email);

  let passwordFilled = false;
  for (const sel of PASSWORD_SELECTORS) {
    if ((await frame.locator(sel).count()) > 0) {
      assertTrustedCredentialTarget(page, frame);
      await fillSecret(frame.locator(sel).first(), password);
      passwordFilled = true;
      break;
    }
  }
  if (!passwordFilled) {
    // 分步表单：先提交邮箱再出密码框
    await clickSubmit(frame);
    const pwDeadline = Date.now() + 15_000;
    while (Date.now() < pwDeadline && !passwordFilled) {
      for (const sel of PASSWORD_SELECTORS) {
        try {
          if ((await frame.locator(sel).count()) > 0) {
            assertTrustedCredentialTarget(page, frame);
            await fillSecret(frame.locator(sel).first(), password);
            passwordFilled = true;
            break;
          }
        } catch {
          // frame 导航中
        }
      }
      if (!passwordFilled) await page.waitForTimeout(300);
    }
    if (!passwordFilled) {
      return { ok: false, detail: "邮箱已提交但密码框未出现（分步表单超时 15s）" };
    }
  }

  await clickSubmit(frame);

  // 等待回到应用：URL 脱离 /auth/* 且页面上不再有密码框（应用页面没有 password input）。
  // 用「密码框消失」作为判据可同时覆盖整页跳转与 iframe 嵌入两种集成方式。
  const returnDeadline = Date.now() + timeoutMs;
  while (Date.now() < returnDeadline) {
    const url = page.url();
    const inAuthRoute = url.includes("/auth/login") || url.includes("/auth/callback");
    let passwordVisible = false;
    let errorVisible = false;
    for (const f of page.frames()) {
      try {
        if ((await f.locator('input[type="password"]').count()) > 0) passwordVisible = true;
        if ((await f.locator('[role="alert"], .error, .error-message').count()) > 0) errorVisible = true;
      } catch {
        // frame 导航中
      }
    }
    if (!inAuthRoute && !passwordVisible && url.startsWith(env.baseUrl)) {
      return { ok: true, detail: `已回到应用：${new URL(url).pathname}` };
    }
    if (passwordVisible && errorVisible) {
      return { ok: false, detail: "IdP 拒绝登录（表单显示错误，可能是凭证错误或账号未激活）" };
    }
    await page.waitForTimeout(500);
  }
  return {
    ok: false,
    detail: `登录提交后 ${timeoutMs}ms 内未回到应用。当前 URL 路径：${safePath(page.url(), env.baseUrl)}`,
  };
}

async function clickSubmit(frame: Frame): Promise<void> {
  for (const sel of SUBMIT_SELECTORS) {
    const loc = frame.locator(sel).first();
    if ((await loc.count()) > 0) {
      await loc.click();
      return;
    }
  }
  // 兜底：密码框内回车
  await frame.locator('input[type="password"]').first().press("Enter");
}

function safePath(url: string, baseUrl: string): string {
  try {
    if (!url.startsWith(baseUrl)) return "(仍在 IdP 域)";
    return new URL(url).pathname;
  } catch {
    return "(无法解析)";
  }
}

// 断言失败时的可读报错：收集页面 console error，供调用方附进断言消息。
export function collectConsoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text().slice(0, 300));
  });
  page.on("pageerror", (err) => errors.push(String(err).slice(0, 300)));
  return errors;
}
