import { expect, test, type Page } from "@playwright/test";
import { appendFileSync } from "node:fs";
import { qaEnv } from "../helpers/env";
import { openAuthenticatedWorkspaceDb } from "../helpers/workspace-db";
import { loginRole } from "../helpers/roles";
import { skipUnlessWrite } from "../helpers/session";
import { enterWritableWorkspace } from "../helpers/workspace";

function mark(stage: string) {
  if (process.env.QA_MEETING_PROGRESS) appendFileSync(process.env.QA_MEETING_PROGRESS, stage + "\n");
}

function observe(page: Page) {
  let renewals = 0;
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      if (payload.includes("fn::meeting_renew(") || payload.includes("fn::meeting_call('renew',")) renewals++;
    });
  });
  return () => renewals;
}

async function designatedMember(page: Page) {
  const { baseUrl, workspaceSlug } = qaEnv();
  const email = process.env.QA_MEMBER_EMAIL;
  if (!email || email === process.env.QA_LOGIN_EMAIL) throw new Error("需要独立合成成员");
  const { db } = await openAuthenticatedWorkspaceDb(page, { baseUrl, targetSlug: workspaceSlug });
  try {
    const [rows] = await db.query<[Array<{ id: unknown }>]>(
      "SELECT id FROM user WHERE kind = 'human' AND disabled_at = NONE AND subject != NONE AND email = $email LIMIT 2",
      { email },
    );
    if (rows.length !== 1) throw new Error("合成成员匹配不唯一");
    return String(rows[0].id);
  } finally {
    await db.close();
  }
}

async function signal(from: Page, to: Page, message: string) {
  const field = from.getByTestId("meeting-chat-input");
  await field.fill(message);
  await field.press("Enter");
  await expect(to.getByTestId("meeting-chat")).toContainText(message, { timeout: 15_000 });
}

async function lobby(page: Page) {
  await enterWritableWorkspace(page);
  const url = new URL("/w/" + qaEnv().workspaceSlug + "/meeting", qaEnv().baseUrl).href;
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(url);
  await expect(page.getByTestId("meeting-create")).toBeVisible({ timeout: 30_000 });
}

test("合成双端日常会议连续在席超过三分钟", async ({ browser }) => {
  test.skip(process.env.QA_MEETING_SOAK !== "1", "仅在双人专用工作区显式运行");
  skipUnlessWrite();
  test.setTimeout(420_000);
  mark("login");
  const host = await loginRole(browser, "primary");
  if (!host) throw new Error("缺少主持人");
  const page = host.page;
  let created = false;
  const end = page.getByTestId("room-end");
  try {
    const peer = await loginRole(browser, "member");
    if (!peer) throw new Error("缺少第二成员");
    try {
      mark("lobby");
      const counts = [observe(page), observe(peer.page)];
      await Promise.all([lobby(page), lobby(peer.page)]);
      mark("member");
      const id = await designatedMember(page);
      mark("create");
      await page.getByTestId("meeting-create").click();
      await page.getByTestId("prejoin-enter").click();
      await expect(end).toBeVisible({ timeout: 30_000 });
      created = true;
      const code = (await page.getByTestId("meeting-code").innerText()).trim().split(/\s+/).at(-1);
      if (!code) throw new Error("未生成会议号");
      await page.locator("aside.side > button").first().click();
      mark("invite");
      const candidates = page.locator(".invite-box input");
      const index = async () => candidates.evaluateAll((els, target) =>
        els.findIndex((el) => el instanceof HTMLInputElement && el.value === target), id);
      await expect.poll(index).toBeGreaterThanOrEqual(0);
      const selected = await candidates.nth(await index()).elementHandle();
      if (await selected.inputValue() !== id) throw new Error("成员变化");
      await selected.check();
      await expect(page.locator(".invite-box input:checked")).toHaveValue(id);
      await page.locator(".invite-box button.primary").click();
      await expect(candidates).toHaveCount(0);
      mark("join");
      await peer.page.getByTestId("meeting-code-input").fill(code);
      await peer.page.getByTestId("meeting-join").click();
      await peer.page.getByTestId("prejoin-enter").click();
      const lists = [page, peer.page].map((p) => p.getByTestId("meeting-members").locator("li"));
      for (const list of lists) await expect(list).toHaveCount(2, { timeout: 40_000 });
      mark("connected");
      for (const p of [page, peer.page]) {
        await expect(p.getByTestId("meeting-peer")).toHaveAttribute("data-status", /^(direct|relay)$/, { timeout: 40_000 });
      }
      await signal(page, peer.page, "synthetic-start");
      mark("soak");
      const start = Date.now();
      const until = start + 190_000;
      do {
        await page.waitForTimeout(5000);
        for (const list of lists) expect(await list.count()).toBe(2);
      } while (Date.now() < until);
      await signal(peer.page, page, "synthetic-finish");
      const totals = counts.map((read) => read());
      mark(`elapsed=${Math.floor((Date.now() - start) / 1000)} renewals=${totals.join(",")}`);
      for (const n of totals) expect(n).toBeGreaterThanOrEqual(4);
      await peer.page.getByTestId("room-leave").click();
      await expect(lists[0]).toHaveCount(1, { timeout: 30_000 });
    } finally {
      await peer.context.close();
    }
  } finally {
    try {
      if (created && await end.isVisible()) {
        page.once("dialog", (dialog) => dialog.accept());
        mark("end");
        await end.click();
        await expect(page.getByTestId("meeting-finished")).toBeVisible();
      }
    } finally {
      await host.context.close();
    }
  }
  mark("passed");
});
