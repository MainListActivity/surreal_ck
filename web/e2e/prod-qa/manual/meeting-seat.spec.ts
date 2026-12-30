import { expect, test, type Page } from "@playwright/test";
import { loginRole } from "../helpers/roles";
import { skipUnlessWrite } from "../helpers/session";
import { enterWritableWorkspace } from "../helpers/workspace";

async function lobby(page: Page) {
  await enterWritableWorkspace(page);
  await page.locator("nav button").filter({ hasText: /^会议$|^Meetings?$/i }).click();
  await expect(page.getByTestId("meeting-create")).toBeVisible({ timeout: 30_000 });
}

test("合成双端日常会议连续在席超过三分钟", async ({ browser }) => {
  test.skip(process.env.QA_MEETING_SOAK !== "1", "仅在双人专用工作区显式运行");
  skipUnlessWrite();
  test.setTimeout(420_000);
  const label = process.env.QA_MEETING_MEMBER_LABEL;
  if (!label) throw new Error("需要指定合成成员显示名");
  const host = await loginRole(browser, "primary");
  if (!host) throw new Error("缺少主持人");
  const page = host.page;
  const end = page.getByTestId("room-end");
  try {
    const peer = await loginRole(browser, "member");
    if (!peer) throw new Error("缺少第二成员");
    try {
      await Promise.all([lobby(page), lobby(peer.page)]);
      await page.getByTestId("meeting-create").click();
      await page.getByTestId("prejoin-enter").click();
      await expect(end).toBeVisible({ timeout: 30_000 });
      const code = (await page.getByTestId("meeting-code").innerText()).trim().split(/\s+/).at(-1);
      if (!code) throw new Error("未生成会议号");
      await page.locator("aside.side > button").first().click();
      const candidates = page.locator(".invite-box label");
      await expect(candidates).toHaveCount(1);
      if ((await candidates.innerText()).trim() !== label) throw new Error("非指定合成成员");
      await candidates.locator("input").check();
      await page.locator(".invite-box button.primary").click();
      await expect(candidates).toHaveCount(0);
      await peer.page.getByTestId("meeting-code-input").fill(code);
      await peer.page.getByTestId("meeting-join").click();
      await peer.page.getByTestId("prejoin-enter").click();
      const lists = [page, peer.page].map((p) => p.getByTestId("meeting-members").locator("li"));
      for (const list of lists) await expect(list).toHaveCount(2, { timeout: 40_000 });
      const until = Date.now() + 190_000;
      do {
        await page.waitForTimeout(5000);
        for (const list of lists) expect(await list.count()).toBe(2);
      } while (Date.now() < until);
      await peer.page.getByTestId("room-leave").click();
      await expect(lists[0]).toHaveCount(1, { timeout: 30_000 });
    } finally {
      await peer.context.close();
    }
  } finally {
    try {
      if (await end.isVisible()) {
        page.once("dialog", (dialog) => dialog.accept());
        await end.click();
        await expect(page.getByTestId("meeting-finished")).toBeVisible();
      }
    } finally {
      await host.context.close();
    }
  }
});
