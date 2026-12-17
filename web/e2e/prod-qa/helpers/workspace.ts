import type { Page } from "@playwright/test";
import { qaEnv } from "./env";

/**
 * 登录会恢复用户上次离开的工作区；QA 账号同时属于多个合成工作区。
 * 配置了 QA_WORKSPACE_SLUG 的验收必须显式进入该工作区，不能把「当前工作区」
 * 当作夹具工作区，否则上一轮切换冒烟会污染后续只读/写读删验收。
 */
export async function gotoConfiguredWorkspace(page: Page): Promise<void> {
  const env = qaEnv();
  if (!env.workspaceSlug) return;
  await page.goto(`${env.baseUrl}/w/${encodeURIComponent(env.workspaceSlug)}`, {
    waitUntil: "domcontentloaded",
  });
}
