import { expect, type Page } from "@playwright/test";
import { enterWritableWorkspace } from "./workspace";
import { readCleanupWorkbook, type SurrealDbLike } from "./workspace-db";

export async function trashCreated(page: Page, db: SurrealDbLike, id: string, name: string) {
  await enterWritableWorkspace(page);
  const row = await readCleanupWorkbook(db, id);
  if (row.name !== name || !/^qa-(claims-573|07h)-/.test(name)) throw new Error("清理目标不符");
  if (row.lifecycle === "trash") return;
  const card = page.locator(".workbook-card").filter({ has: page.getByRole("heading", { name, exact: true }) });
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await card.hover();
  await card.locator(".more-trigger").click();
  page.once("dialog", async dialog => {
    if (dialog.type() === "confirm" && dialog.message().includes(name) && /回收站|trash/i.test(dialog.message())) await dialog.accept();
    else await dialog.dismiss();
  });
  await card.getByRole("menuitem", { name: /删除|Move to Trash/i }).click();
  await expect(card).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(async () => (await readCleanupWorkbook(db, id)).lifecycle).toBe("trash");
  console.log("QA_WORKBOOK_TRASH_VERIFIED");
}
