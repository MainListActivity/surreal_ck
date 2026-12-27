import { expect } from "@playwright/test";
import { RecordId } from "surrealdb";
import { extractWorkbookIdFromUrl, formatRecordId } from "../helpers/claims-import";
import { qaEnv } from "../helpers/env";
import { skipUnlessWrite, test } from "../helpers/session";
import { enterWritableWorkspace } from "../helpers/workspace";
import { openAuthenticatedWorkspaceDb } from "../helpers/workspace-db";
import { trashCreated } from "../helpers/trash-created";

test.beforeEach(() => skipUnlessWrite());

test("07h: 两个 tab 打开同一表格，tab A 编辑后 tab B 经 LIVE 自动更新", async ({ authedPage: a }) => {
  test.setTimeout(240_000);
  await enterWritableWorkspace(a);
  const env = qaEnv();
  const { db } = await openAuthenticatedWorkspaceDb(a, { baseUrl: env.baseUrl, targetSlug: env.workspaceSlug });
  const name = "qa-07h-" + crypto.randomUUID();
  const failures: unknown[] = [];
  let created: string | null = null;
  try {
    const [before] = await db.query<[unknown[]]>("SELECT VALUE id FROM workbook;");
    await a.locator("button.qa.qa-brand").click();
    await a.waitForURL(url => !!extractWorkbookIdFromUrl(url.href), { timeout: 60_000 });
    const id = extractWorkbookIdFromUrl(a.url());
    if (!id || before.map(formatRecordId).includes(id)) throw new Error("07h 未能确认新工作簿");
    await db.query("UPDATE $id SET name = $name;", { id: new RecordId("workbook", id.slice(9)), name });
    created = id;
    const cell = "revogr-data .rgRow .rgCell:not(.disabled)";
    await a.locator("button.grid-footer").click();
    await expect(a.locator(cell).first()).toBeVisible();
    const edit = async (value: string) => {
      await a.locator(cell).first().dblclick();
      await a.locator("revogr-data input, revogr-data textarea, revo-grid input, revo-grid textarea").first().fill(value);
      await a.keyboard.press("Enter");
    };
    // “添加新记录”先创建本地空行。填值提交后才有可供另一标签读取的记录。
    await edit(name);
    // 通过同源窗口打开，浏览器在创建时复制当前标签页的 sessionStorage。
    const [b] = await Promise.all([a.waitForEvent("popup"), a.evaluate(() => { window.open(location.href, "_blank"); })]);
    try {
      await expect(b.locator(cell).filter({ hasText: name })).toBeVisible({ timeout: 45_000 });
      expect(extractWorkbookIdFromUrl(b.url())).toBe(id);
      const marker = "qa07h-" + Date.now();
      await edit(marker);
      await expect(b.locator(cell).filter({ hasText: marker })).toBeVisible({ timeout: 20_000 });
      console.log("07h LIVE confirmed");
    } finally { await b.close().catch(error => failures.push(error)); }
  } catch (error) {
    console.log("07h LIVE not confirmed");
    failures.push(error);
  }
  try {
    if (created) {
      await trashCreated(a, db, created, name);
      console.log("07h CLEANUP verified");
    } else {
      console.log("07h CLEANUP no confirmed target");
    }
  } catch (error) {
    console.log("07h CLEANUP failed", error instanceof Error && error.message === "QA_TRASH_BLOCKED_MEETING"
      ? "QA_TRASH_BLOCKED_MEETING" : "QA_TRASH_NOT_VERIFIED");
    failures.push(error);
  }
  await db.close().catch(error => failures.push(error));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "07h 多个步骤失败");
});
