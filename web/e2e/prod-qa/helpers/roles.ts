import type { Browser, BrowserContext, Page } from "@playwright/test";
import { loginWithPassword } from "./auth";

// 多角色凭证契约（全部只从运行时环境变量读取）：
//   QA_LOGIN_EMAIL / QA_LOGIN_PASSWORD       主账号（主持人/管理员）
//   QA_MEMBER_EMAIL / QA_MEMBER_PASSWORD     第二成员（普通成员）
//   QA_OPS_EMAIL / QA_OPS_PASSWORD           运营账号（/ops/ 只读）
//   QA_CREDITOR_TOKEN                        债权人门户有效 token（可选，secret）
export type QaRole = "primary" | "member" | "ops";

function roleEnv(role: QaRole): { email?: string; password?: string } {
  switch (role) {
    case "member":
      return { email: process.env.QA_MEMBER_EMAIL, password: process.env.QA_MEMBER_PASSWORD };
    case "ops":
      return { email: process.env.QA_OPS_EMAIL, password: process.env.QA_OPS_PASSWORD };
    default:
      return { email: process.env.QA_LOGIN_EMAIL, password: process.env.QA_LOGIN_PASSWORD };
  }
}

export function roleCredentials(role: QaRole): { email: string; password: string } | null {
  const creds = roleEnv(role);
  if (!creds.email || !creds.password) return null;
  return { email: creds.email, password: creds.password };
}

export function roleEnvNames(role: QaRole): string {
  switch (role) {
    case "member":
      return "QA_MEMBER_EMAIL/QA_MEMBER_PASSWORD";
    case "ops":
      return "QA_OPS_EMAIL/QA_OPS_PASSWORD";
    default:
      return "QA_LOGIN_EMAIL/QA_LOGIN_PASSWORD";
  }
}

export interface RoleSession {
  context: BrowserContext;
  page: Page;
  role: QaRole;
}

// 在独立 browser context 中登录指定角色。凭证缺失返回 null（调用方 skip）。
export async function loginRole(
  browser: Browser,
  role: QaRole,
  opts: { timeoutMs?: number } = {},
): Promise<RoleSession | null> {
  const creds = roleCredentials(role);
  if (!creds) return null;
  const context = await browser.newContext({ locale: "zh-CN" });
  const page = await context.newPage();
  const result = await loginWithPassword(page, creds.email, creds.password, opts);
  if (!result.ok) {
    await context.close();
    throw new Error(`${role} 角色 IdP 登录失败：${result.detail}`);
  }
  return { context, page, role };
}

// 清理注册表：写操作项在测试期间产生的 QA 数据按 LIFO 清理，
// 即使断言失败也会在 afterEach/afterAll 中执行。
export class QaCleanup {
  private tasks: { name: string; run: () => Promise<void> }[] = [];

  register(name: string, run: () => Promise<void>): void {
    this.tasks.push({ name, run });
  }

  async runAll(): Promise<{ name: string; ok: boolean; error?: string }[]> {
    const results: { name: string; ok: boolean; error?: string }[] = [];
    for (const task of [...this.tasks].reverse()) {
      try {
        await task.run();
        results.push({ name: task.name, ok: true });
      } catch (error) {
        results.push({ name: task.name, ok: false, error: String(error).slice(0, 200) });
      }
    }
    this.tasks = [];
    return results;
  }
}
