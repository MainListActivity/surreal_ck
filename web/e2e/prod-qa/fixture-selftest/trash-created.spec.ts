import { expect, test } from "@playwright/test";
import { trashCreated } from "../helpers/trash-created";
import type { SurrealDbLike } from "../helpers/workspace-db";

for (const blocked of [true, false]) {
  test(`回收站收尾：${blocked ? "列表被错误页替代时明确报会议阻止" : "独立读回对应工作簿"}`, async ({ page }) => {
    const old = { ...process.env };
    const name = "qa-07h-fixture";
    let lifecycle = "active";
    let reads = 0;
    const db: SurrealDbLike = {
      async connect() {}, async authenticate() {}, async use() {}, async close() {},
      async query<T extends unknown[]>() {
        reads++;
        return [[{ name, lifecycle }]] as unknown as T;
      },
    };
    try {
      process.env.QA_BASE_URL = "https://cleanup.invalid";
      process.env.QA_WORKSPACE_SLUG = "qa-cleanup";
      await page.exposeFunction("finish", () => { lifecycle = "trash"; });
      await page.route("**/*", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: `
        <article class="workbook-card"><h3>${name}</h3><button class="more-trigger">...</button>
        <button role="menuitem" onclick="if(confirm('移入回收站 ${name}？')){
          document.body.innerHTML='';
          ${blocked ? "alert('无法移入回收站：仍有未结束的线上会议。')" : "window.finish()"}
        }">删除</button></article>` }));
      const cleanup = trashCreated(page, db, "workbook:fixture", name);
      if (blocked) await expect(cleanup).rejects.toThrow("QA_TRASH_BLOCKED_MEETING");
      else {
        await cleanup;
        expect(reads).toBeGreaterThan(1);
      }
    } finally {
      for (const key of ["QA_BASE_URL", "QA_WORKSPACE_SLUG"]) {
        if (old[key] === undefined) delete process.env[key];
        else process.env[key] = old[key];
      }
    }
  });
}
