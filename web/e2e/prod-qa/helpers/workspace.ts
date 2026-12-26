import type { Page } from "@playwright/test";
import { isProtectedMonitorWorkspace } from "./claims-import";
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

/** 写入类验收只接受明确配置的合成工作区。拒绝时报错而不是跳过，否则一项没跑也会显示通过。 */
export function requireWritableWorkspace(slug: string | undefined): string {
  if (!slug || !/^(qa|kit)-[a-z0-9-]{1,60}$/.test(slug)) throw new Error("QA_WRITE_BLOCKED_NOT_SYNTHETIC_WORKSPACE");
  if (isProtectedMonitorWorkspace(slug)) throw new Error("QA_WRITE_BLOCKED_PROTECTED_WORKSPACE");
  return slug;
}

/** 登录会恢复上次离开的工作区，所以任何写入前都要进入配置的工作区并确认没有被带到别处。 */
export async function enterWritableWorkspace(page: Page): Promise<void> {
  const slug = requireWritableWorkspace(qaEnv().workspaceSlug);
  await gotoConfiguredWorkspace(page);
  // 等应用完成启动和可能的改道，再核对最终地址。
  await page.waitForTimeout(5_000);
  const { origin, pathname } = new URL(page.url());
  if (origin !== new URL(qaEnv().baseUrl).origin || pathname.split("/")[1] !== "w" || pathname.split("/")[2] !== slug) {
    throw new Error("QA_WRITE_BLOCKED_OUTSIDE_CONFIGURED_WORKSPACE");
  }
}
