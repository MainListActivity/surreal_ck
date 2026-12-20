// 一次性手动清理项：删除 qa-synth-monitor 中历史失败运行遗留的 qa-claims-fixture（workbook:9e2164216dbf538d）。
// 仅在 workflow_dispatch 显式选择 item=cleanup-qa-claims-fixture 且 enable_write=true 时运行；
// 清理成功后按计划删除本文件与 workflow 选项。
import { test } from "@playwright/test";
import { qaEnv } from "../helpers/env";
import { loginRole, roleCredentials, roleEnvNames } from "../helpers/roles";
import { skipUnlessWrite } from "../helpers/session";
import {
  deleteWorkbookExact,
  openAuthenticatedWorkspaceDb,
  type SheetRow,
  verifyOneOffCleanupPostcondition,
  verifyOneOffCleanupPrecondition,
  type WorkbookRow,
} from "../helpers/workspace-db";

const TARGET_WORKSPACE_SLUG = "qa-synth-monitor";
const TARGET_WORKBOOK_ID = "workbook:9e2164216dbf538d";
const TARGET_WORKBOOK_NAME = "qa-claims-fixture";
const EXPECTED_OTHER_WORKBOOKS = 2;

test("cleanup-qa-claims-fixture: 精确删除遗留测试工作簿并核对其余两工作簿不变", async ({ browser }) => {
  skipUnlessWrite();
  test.setTimeout(180_000);

  if (!roleCredentials("primary")) {
    throw new Error(`缺少 ${roleEnvNames("primary")}，无法执行一次性清理`);
  }
  const session = await loginRole(browser, "primary");
  if (!session) {
    throw new Error(`登录未建立会话（缺少 ${roleEnvNames("primary")}）`);
  }

  let db: Awaited<ReturnType<typeof openAuthenticatedWorkspaceDb>>["db"] | null = null;
  try {
    const env = qaEnv();
    const opened = await openAuthenticatedWorkspaceDb(session.page, {
      baseUrl: env.baseUrl,
      targetSlug: TARGET_WORKSPACE_SLUG,
    });
    db = opened.db;
    console.log(`ONE_OFF_CLEANUP_CONNECTED workspace=${TARGET_WORKSPACE_SLUG} db=${opened.database}`);

    const [workbooksBefore] = await db.query<[WorkbookRow[]]>("SELECT id, name FROM workbook;");
    const [sheetsBefore] = await db.query<[SheetRow[]]>("SELECT id, workbook, table_name FROM sheet;");
    const { target, othersBefore } = verifyOneOffCleanupPrecondition({
      workbooks: workbooksBefore ?? [],
      sheets: sheetsBefore ?? [],
      targetWorkbookId: TARGET_WORKBOOK_ID,
      targetWorkbookName: TARGET_WORKBOOK_NAME,
      expectedOtherCount: EXPECTED_OTHER_WORKBOOKS,
    });
    console.log(
      `ONE_OFF_CLEANUP_PRECHECK_OK targetId=${target.id} targetName=${target.name} targetSheets=${target.sheets.length} otherCount=${othersBefore.length}`,
    );

    await deleteWorkbookExact(db, TARGET_WORKBOOK_ID);

    const [workbooksAfter] = await db.query<[WorkbookRow[]]>("SELECT id, name FROM workbook;");
    const [sheetsAfter] = await db.query<[SheetRow[]]>("SELECT id, workbook, table_name FROM sheet;");
    const remaining = verifyOneOffCleanupPostcondition({
      workbooks: workbooksAfter ?? [],
      sheets: sheetsAfter ?? [],
      targetWorkbookId: TARGET_WORKBOOK_ID,
      othersBefore,
    });
    console.log(
      `ONE_OFF_CLEANUP_DONE deleted=${TARGET_WORKBOOK_ID} remainingIds=${remaining.map((item) => item.id).join(",")} unchanged=true`,
    );
  } finally {
    await db?.close().catch(() => undefined);
    await session.context.close().catch(() => undefined);
  }
});
