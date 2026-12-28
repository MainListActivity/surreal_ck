import { expect, type Dialog, type Page } from "@playwright/test";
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
  let rejection = "";
  let confirmed = false;
  const handle = async (dialog: Dialog) => {
    if (!confirmed && dialog.type() === "confirm" && dialog.message().includes(name) && /回收站|trash/i.test(dialog.message())) {
      confirmed = true;
      await dialog.accept();
      return;
    }
    rejection = /未结束的线上会议|online meeting is still open/i.test(dialog.message())
      ? "QA_TRASH_BLOCKED_MEETING"
      : "QA_TRASH_UNEXPECTED_DIALOG";
    await dialog.dismiss();
  };
  page.on("dialog", handle);
  try {
    await card.getByRole("menuitem", { name: /删除|Move to Trash/i }).click();
    // 写入被拒时，错误提示也会替换整个列表。卡片消失不能证明移入成功。
    await expect.poll(async () => {
      if (rejection) return rejection;
      const { lifecycle } = await readCleanupWorkbook(db, id);
      return lifecycle === "trash" && confirmed ? "trash" : "pending";
    }).not.toBe("pending");
    if (rejection) throw new Error(rejection);
    await expect(card).toHaveCount(0, { timeout: 30_000 });
    console.log("QA_WORKBOOK_TRASH_VERIFIED");
  } finally {
    page.off("dialog", handle);
  }
}
