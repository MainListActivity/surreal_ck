import { test as base, type Page } from "@playwright/test";
import { collectConsoleErrors, loginWithPassword } from "./auth";
import { hasLoginCredentials, qaEnv } from "./env";
import { requireWritableWorkspace } from "./workspace";

// 登录态 fixture：凭证缺失时 skip（而非 fail），写操作项默认跳过。
export const qaTest = base.extend<{ authedPage: Page; consoleErrors: string[] }>({
  consoleErrors: async ({ page }, use) => {
    const errors = collectConsoleErrors(page);
    await use(errors);
  },
  authedPage: async ({ page }, use, testInfo) => {
    const env = qaEnv();
    if (!hasLoginCredentials(env)) {
      testInfo.skip(true, "缺少 QA_LOGIN_EMAIL / QA_LOGIN_PASSWORD（运行时环境变量，不入库）");
    }
    const result = await loginWithPassword(page, env.email!, env.password!);
    if (!result.ok) {
      throw new Error(`IdP 登录失败：${result.detail}`);
    }
    await use(page);
  },
});

export { qaTest as test };
export { expect } from "@playwright/test";

/** 未开写入则跳过；开了写入但目标不是可写的合成工作区则在登录前直接失败。 */
export function skipUnlessWrite(): void {
  const env = qaEnv();
  if (!env.writeEnabled) {
    qaTest.skip(true, "写操作项默认不跑：需显式 QA_ENABLE_WRITE=1");
  }
  requireWritableWorkspace(env.workspaceSlug);
}

/** 会消耗 AI、转写额度或一次性资格的项：成组运行时一律跳过，只有单独选中（ITEM 等于该项）才跑。 */
export function skipUnlessSelected(item: string): void {
  qaTest.skip(process.env.ITEM !== item, `会产生费用或一次性消耗，仅在单独选择 ${item} 时运行`);
}
