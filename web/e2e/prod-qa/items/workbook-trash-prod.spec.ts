import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { RecordId } from "surrealdb";
import { loginWithPassword } from "../helpers/auth";
import {
  extractWorkbookIdFromUrl,
  formatRecordId,
  isSafeEntityTableName,
  isSafeWorkbookId,
} from "../helpers/claims-import";
import {
  decodeJwtPayload,
  openAuthenticatedWorkspaceDb,
  type SurrealDbLike,
} from "../helpers/workspace-db";

test.describe.configure({ timeout: 360_000 });
test.skip(
  process.env.QA_WORKBOOK_TRASH_EXPLICIT !== "1",
  "仅限 main 上单项手动派发",
);

const baseUrl = process.env.QA_BASE_URL ?? "https://l.maplayer.top";
const adminEmail = process.env.QA_WORKBOOK_TRASH_ADMIN_EMAIL?.trim() ?? "";
const adminPassword = process.env.QA_WORKBOOK_TRASH_ADMIN_PASSWORD ?? "";
const memberEmail = process.env.QA_WORKBOOK_TRASH_MEMBER_EMAIL?.trim() ?? "";
const memberPassword = process.env.QA_WORKBOOK_TRASH_MEMBER_PASSWORD ?? "";
const slug = process.env.QA_WORKBOOK_TRASH_WORKSPACE_SLUG?.trim() ?? "";
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface EntityRow {
  id: string;
  value: string;
}

interface CreatedWorkbookInfo {
  workbookId: string;
  workbookRecordId: RecordId;
  sheetId: string;
  sheetRecordId: RecordId;
  tableName: string;
  colKey: string;
}

function requireProductionConfig(): void {
  if (baseUrl !== "https://l.maplayer.top") {
    throw new Error("WORKBOOK_TRASH_BLOCKED_UNTRUSTED_TARGET");
  }
  if (!/^qa-wbtrash-[a-z0-9-]{1,40}$/.test(slug)) {
    throw new Error("WORKBOOK_TRASH_BLOCKED_BAD_WORKSPACE");
  }
  if (!adminEmail || !adminPassword || !memberEmail || !memberPassword) {
    throw new Error("WORKBOOK_TRASH_BLOCKED_NO_CREDENTIALS");
  }
}

function classifyTokenAc(
  token: string,
): "admin" | "participant" | "employee" | "other" {
  const claims = decodeJwtPayload(token);
  if (claims.ac === "admin") return "admin";
  if (claims.ac === "participant") return "participant";
  if (claims.ac === "employee") return "employee";
  return "other";
}

function toRecordId(fullId: string): RecordId {
  const sep = fullId.indexOf(":");
  if (sep <= 0 || sep === fullId.length - 1) {
    throw new Error(`WORKBOOK_TRASH_BAD_RECORD_ID:${fullId}`);
  }
  const table = fullId.slice(0, sep);
  const key = fullId.slice(sep + 1);
  if (!IDENTIFIER_RE.test(table) || !/^[A-Za-z0-9_]+$/.test(key)) {
    throw new Error(`WORKBOOK_TRASH_BAD_RECORD_ID:${fullId}`);
  }
  return new RecordId(table, key);
}

function blankWorkbookButton(page: Page) {
  return page.locator("button.qa.qa-brand");
}

function pickEditableColumnKey(columnDefs: unknown): string {
  if (Array.isArray(columnDefs)) {
    for (const item of columnDefs) {
      if (!item || typeof item !== "object") continue;
      const col = item as {
        key?: unknown;
        field_type?: unknown;
        fieldType?: unknown;
      };
      const type =
        typeof col.field_type === "string"
          ? col.field_type
          : typeof col.fieldType === "string"
            ? col.fieldType
            : "";
      if (type === "formula") continue;
      if (typeof col.key === "string" && IDENTIFIER_RE.test(col.key)) {
        return col.key;
      }
    }
  }
  return "name";
}

async function login(
  page: Page,
  email: string,
  password: string,
): Promise<void> {
  const result = await loginWithPassword(page, email, password, {
    timeoutMs: 120_000,
  });
  expect(result.ok, `登录失败：${result.detail}`).toBe(true);
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page.locator(".workspace-name")).toContainText(slug, {
    timeout: 90_000,
  });
}

async function screenshot(
  page: Page,
  testInfo: TestInfo,
  name: string,
): Promise<void> {
  const path = testInfo.outputPath(name);
  await page.screenshot({ path });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

async function createNewBlankWorkbook(
  page: Page,
  db: SurrealDbLike,
  registered: string[],
): Promise<CreatedWorkbookInfo> {
  const btn = blankWorkbookButton(page);
  await expect(btn).toBeVisible({ timeout: 30_000 });
  await expect(btn).toBeEnabled({ timeout: 60_000 });
  await btn.click();

  await expect
    .poll(() => extractWorkbookIdFromUrl(page.url()), { timeout: 60_000 })
    .not.toBeNull();
  const workbookId = extractWorkbookIdFromUrl(page.url()) ?? "";
  if (!isSafeWorkbookId(workbookId)) {
    throw new Error("WORKBOOK_TRASH_CREATED_WORKBOOK_URL_INVALID");
  }
  registered.push(workbookId);
  await expect(page.locator(".grid-footer")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("strong button").first()).toBeVisible({
    timeout: 15_000,
  });

  const workbookRecordId = toRecordId(workbookId);
  const [sheetRows] = await db.query<
    [Array<{ id?: unknown; table_name?: unknown; column_defs?: unknown }>]
  >(
    "SELECT id, table_name, column_defs FROM sheet WHERE workbook = $workbookId LIMIT 1;",
    { workbookId: workbookRecordId },
  );
  const sheet = sheetRows?.[0];
  const sheetId = formatRecordId(sheet?.id);
  const tableName =
    typeof sheet?.table_name === "string" ? sheet.table_name : "";
  if (!sheetId || !isSafeEntityTableName(tableName)) {
    throw new Error("WORKBOOK_TRASH_CREATED_SHEET_INVALID");
  }
  const colKey = pickEditableColumnKey(sheet?.column_defs);
  return {
    workbookId,
    workbookRecordId,
    sheetId,
    sheetRecordId: toRecordId(sheetId),
    tableName,
    colKey,
  };
}

async function readEntityRowCount(
  db: SurrealDbLike,
  tableName: string,
): Promise<number> {
  if (!isSafeEntityTableName(tableName)) {
    throw new Error("WORKBOOK_TRASH_BAD_TABLE_NAME");
  }
  const [rows] = await db.query<[Array<{ count?: unknown }>]>(
    `SELECT count() AS count FROM ${tableName} GROUP ALL;`,
  );
  return Number(rows?.[0]?.count ?? 0);
}

async function readEntityRows(
  db: SurrealDbLike,
  tableName: string,
  colKey: string,
): Promise<EntityRow[]> {
  if (!isSafeEntityTableName(tableName) || !IDENTIFIER_RE.test(colKey)) {
    throw new Error("WORKBOOK_TRASH_BAD_TABLE_OR_COL");
  }
  const [rows] = await db.query<[Array<Record<string, unknown>>]>(
    `SELECT id, ${colKey} FROM ${tableName};`,
  );
  return (rows ?? []).map((row) => ({
    id: formatRecordId(row.id),
    value: typeof row[colKey] === "string" ? row[colKey] : String(row[colKey] ?? ""),
  }));
}

function assertExactUniqueValues(
  rows: readonly EntityRow[],
  expectedValues: readonly string[],
  label: string,
): void {
  expect(rows.length, `${label}: 数据库行数必须精确等于 ${expectedValues.length}`).toBe(
    expectedValues.length,
  );
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.value, (counts.get(row.value) ?? 0) + 1);
  }
  for (const expected of expectedValues) {
    expect(
      counts.get(expected) ?? 0,
      `${label}: 值 ${expected} 必须恰好出现 1 次`,
    ).toBe(1);
  }
}

async function moveCreatedWorkbookToTrashIfActive(
  db: SurrealDbLike,
  workbookId: string,
): Promise<void> {
  if (!isSafeWorkbookId(workbookId)) return;
  const recordId = toRecordId(workbookId);
  const [rows] = await db.query<
    [Array<{ lifecycle?: unknown; lifecycle_revision?: unknown }>]
  >("SELECT lifecycle, lifecycle_revision FROM $id LIMIT 1;", { id: recordId });
  const current = rows?.[0];
  if (!current || current.lifecycle === "trash") return;
  const revision =
    typeof current.lifecycle_revision === "number"
      ? current.lifecycle_revision
      : 0;
  const operationId = crypto.randomUUID();
  const fingerprint = `${workbookId}:${revision}`;
  await db.query(
    `UPDATE $id SET
      lifecycle = 'trash',
      deleted_at = time::now(),
      deleted_by = fn::current_user(),
      trash_expires_at = time::now() + 30d,
      trash_operation_id = $operationId,
      trash_fingerprint = $fingerprint,
      lifecycle_revision = $nextRevision
    WHERE (lifecycle = NONE OR lifecycle = 'active')
      AND (lifecycle_revision = $revision OR (lifecycle_revision = NONE AND $revision = 0))
    RETURN NONE;`,
    {
      id: recordId,
      operationId,
      fingerprint,
      revision,
      nextRevision: revision + 1,
    },
  );
}

async function probeMemberWriteOutcome(
  action: () => Promise<unknown[]>,
): Promise<"threw" | "empty" | "wrote"> {
  try {
    const result = await action();
    const first = result?.[0];
    if (Array.isArray(first)) {
      return first.length === 0 ? "empty" : "wrote";
    }
    return first == null ? "empty" : "wrote";
  } catch {
    return "threw";
  }
}

test("workbook trash: admin lifecycle, member boundary, blockers and old-page writes", async ({
  browser,
}, testInfo) => {
  requireProductionConfig();
  const runTag = Date.now().toString(36);
  if (!/^[a-z0-9]+$/.test(runTag)) {
    throw new Error("WORKBOOK_TRASH_BAD_RUN_TAG");
  }
  const renamedTitle = `QA_TRASH_OLD_PAGE_${runTag}`;
  const blockerTitle = `QA_TRASH_BLOCKER_${runTag}`;
  const editedRow1 = `QA_TRASH_ROW_1_EDITED_${runTag}`;
  const addedRow4 = `QA_TRASH_ROW_4_ADDED_${runTag}`;

  const adminContext = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  const adminPage = await adminContext.newPage();
  const memberContext = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  const memberPage = await memberContext.newPage();
  let db: SurrealDbLike | undefined;
  let memberDb: SurrealDbLike | undefined;
  const createdWorkbookIds: string[] = [];
  let dataBook: CreatedWorkbookInfo | undefined;
  const runRecord = new RecordId("workflow_run", `qa_trash_${runTag}`);
  const blockerRunId = `qa-trash-${runTag}`;
  const uiRows = [1, 2, 3].map(i => `QA_TRASH_ROW_${i}_${runTag}`);

  try {
    await login(adminPage, adminEmail, adminPassword);
    const opened = await openAuthenticatedWorkspaceDb(adminPage, {
      baseUrl,
      targetSlug: slug,
    });
    const adminDb = opened.db;
    db = adminDb;

    // 1. 只通过新建按钮创建全新空白工作簿，并从 URL 精确取得 workbookId。
    const created = await createNewBlankWorkbook(adminPage, adminDb, createdWorkbookIds);
    dataBook = created;
    const initialCount = await readEntityRowCount(adminDb, created.tableName);
    expect(initialCount, "新建空白工作簿初始行数必须为 0").toBe(0);
    console.log(
      `[workbook-trash-prod] created=${created.workbookId} col=${created.colKey} initial_rows=${initialCount}`,
    );

    // 2. 通过 UI 写入 3 行，逐行等待数据库落盘后再刷新，用数据库行数证明无重复。
    const addRow = adminPage.locator("button.grid-footer");

    for (let i = 0; i < uiRows.length; i += 1) {
      const targetValue = uiRows[i]!;
      await addRow.click();
      const editableRows = adminPage.locator(".rgRow:has(.rgCell:not(.disabled))");
      await expect(editableRows).toHaveCount(i + 1, { timeout: 15_000 });
      const cell = editableRows
        .last()
        .locator(".rgCell:not(.disabled)")
        .first();
      await cell.dblclick();
      const editor = adminPage
        .locator(
          "revogr-data input, revogr-data textarea, revo-grid input, revo-grid textarea",
        )
        .first();
      await expect(editor).toBeVisible({ timeout: 10_000 });
      await editor.fill(targetValue);
      await adminPage.keyboard.press("Enter");
      await expect
        .poll(
          async () => {
            const current = await readEntityRows(
              adminDb,
              created.tableName,
              created.colKey,
            );
            return (
              current.length === i + 1 &&
              current.some((row) => row.value === targetValue)
            );
          },
          { timeout: 25_000 },
        )
        .toBe(true);
    }

    await adminPage.reload({ waitUntil: "domcontentloaded" });
    await expect(adminPage.locator(".grid-footer")).toBeVisible({
      timeout: 45_000,
    });
    const rowsAfterReload = await readEntityRows(
      adminDb,
      created.tableName,
      created.colKey,
    );
    assertExactUniqueValues(rowsAfterReload, uiRows, "刷新后 3 行校验");
    for (const value of uiRows) {
      const cellText = adminPage.getByText(value, { exact: true });
      await expect(cellText).toHaveCount(1, { timeout: 20_000 });
      await expect(cellText).toBeVisible({ timeout: 20_000 });
    }
    console.log(
      `[workbook-trash-prod] after_ui_3rows=${rowsAfterReload.length}`,
    );

    // 3. 活跃工作簿上的旧页面写入：改名 + 改单元格 + 加行。
    await adminDb.query("UPDATE $id SET name = $name;", {
      id: created.workbookRecordId,
      name: renamedTitle,
    });
    const [renamedRows] = await adminDb.query<[Array<{ name?: unknown }>]>(
      "SELECT name FROM $id LIMIT 1;",
      { id: created.workbookRecordId },
    );
    expect(renamedRows?.[0]?.name).toBe(renamedTitle);
    // 编辑器顶栏标题不订阅 workbook 表 LIVE，刷新页面后读回最新名称。
    await adminPage.reload({ waitUntil: "domcontentloaded" });
    await expect(adminPage.locator(".grid-footer")).toBeVisible({
      timeout: 45_000,
    });
    await expect(adminPage.locator("strong button").first()).toHaveText(
      renamedTitle,
      { timeout: 15_000 },
    );

    const row1 = rowsAfterReload.find((row) => row.value === uiRows[0]);
    if (!row1?.id) {
      throw new Error("WORKBOOK_TRASH_ROW1_NOT_FOUND");
    }
    const row1RecordId = toRecordId(row1.id);
    await adminDb.query(`UPDATE $rowId SET ${created.colKey} = $value;`, {
      rowId: row1RecordId,
      value: editedRow1,
    });
    const rowsAfterEdit = await readEntityRows(
      adminDb,
      created.tableName,
      created.colKey,
    );
    assertExactUniqueValues(
      rowsAfterEdit,
      [editedRow1, uiRows[1]!, uiRows[2]!],
      "旧页面改单元格校验",
    );
    console.log(
      `[workbook-trash-prod] after_old_edit=${rowsAfterEdit.length}`,
    );

    await adminDb.query(
      `CREATE ${created.tableName} CONTENT { ${created.colKey}: $value };`,
      { value: addedRow4 },
    );
    const expectedFour = [
      editedRow1,
      uiRows[1]!,
      uiRows[2]!,
      addedRow4,
    ];
    const rowsAfterAdd = await readEntityRows(
      adminDb,
      created.tableName,
      created.colKey,
    );
    assertExactUniqueValues(rowsAfterAdd, expectedFour, "旧页面加行校验");
    console.log(`[workbook-trash-prod] after_old_add=${rowsAfterAdd.length}`);

    await adminPage.reload({ waitUntil: "domcontentloaded" });
    await expect(adminPage.locator(".grid-footer")).toBeVisible({
      timeout: 45_000,
    });
    for (const value of [editedRow1, addedRow4]) {
      const cellText = adminPage.getByText(value, { exact: true });
      await expect(cellText).toHaveCount(1, { timeout: 20_000 });
      await expect(cellText).toBeVisible({ timeout: 20_000 });
    }

    // 4. 管理员删除（移入回收站）+ 回收站态围栏校验。
    await adminPage.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
      waitUntil: "domcontentloaded",
    });
    const card = adminPage
      .locator(".workbook-card")
      .filter({ hasText: renamedTitle });
    await expect(card).toHaveCount(1, { timeout: 30_000 });
    await expect(card).toBeVisible({ timeout: 30_000 });
    // HomeScreen 对 .more-menu 默认设置 opacity: 0 / pointer-events: none，需先 hover 才能点击。
    await card.hover({ timeout: 10_000 });
    const moreTrigger = card.locator(".more-trigger");
    await expect(moreTrigger).toBeVisible({ timeout: 10_000 });
    await moreTrigger.click({ timeout: 10_000 });
    const deleteMenuItem = card.getByRole("menuitem", {
      name: /删除|Move to Trash/,
    });
    await expect(deleteMenuItem).toBeVisible({ timeout: 10_000 });
    const confirmDialog = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("确认删除弹窗未在 10s 内出现")),
        10_000,
      );
      adminPage.once("dialog", async (dialog) => {
        clearTimeout(timer);
        const text = dialog.message();
        await dialog.accept();
        resolve(text);
      });
    });
    await deleteMenuItem.click({ timeout: 10_000 });
    expect(await confirmDialog).toContain(renamedTitle);
    await expect(card).toHaveCount(0, { timeout: 30_000 });

    await expect(
      adminDb.query("UPDATE $id SET name = $name;", {
        id: created.workbookRecordId,
        name: "QA_TRASH_OLD_PAGE_SHOULD_BE_REJECTED",
      }),
    ).rejects.toThrow();
    await expect(
      adminDb.query("UPDATE $id SET label = $label;", {
        id: created.sheetRecordId,
        label: "QA_TRASH_SHEET_SHOULD_BE_REJECTED",
      }),
    ).rejects.toThrow();

    // 5. 普通成员边界：看不到回收站、DELETE 被拒、回收站态旧页面改单元格/加行不生效。
    await login(memberPage, memberEmail, memberPassword);
    const openedMember = await openAuthenticatedWorkspaceDb(memberPage, {
      baseUrl,
      targetSlug: slug,
    });
    const activeMemberDb = openedMember.db;
    memberDb = activeMemberDb;
    const memberAc = classifyTokenAc(openedMember.token);
    const sameEmail = adminEmail.toLowerCase() === memberEmail.toLowerCase();
    const broadTrashMatches = await memberPage
      .getByRole("button", { name: /回收站|Trash/ })
      .evaluateAll((nodes) =>
        nodes.map((node) => ({
          inToolNav: Boolean(node.closest(".side-nav .tool-nav")),
          inSideNav: Boolean(node.closest(".side-nav")),
          isUserName: node.classList.contains("user-name"),
          isCardMain: node.classList.contains("card-main"),
          isWorkspaceName: node.classList.contains("workspace-name"),
          exactTrash: /^(回收站|Trash)$/u.test((node.textContent ?? "").trim()),
        })),
      );
    const trashBtnCount = broadTrashMatches.length;
    console.log(
      `[workbook-trash-prod] member_role_probe ac=${memberAc} same_email=${sameEmail} trash_btn_count=${trashBtnCount} broad_matches=${JSON.stringify(broadTrashMatches)}`,
    );
    expect(
      memberAc,
      `普通成员测试账号在目标工作区的 token ac=${memberAc}（same_email=${sameEmail}），预期为 participant`,
    ).toBe("participant");
    await expect(
      memberPage
        .locator(".side-nav .tool-nav")
        .getByRole("button", { name: /^(回收站|Trash)$/u }),
    ).toHaveCount(0, { timeout: 10_000 });
    // SurrealDB 对 RECORD 成员（$auth.is_admin = false）在 PERMISSIONS 层过滤 DELETE，可能返回空数组而非抛错；
    // 用 probeMemberWriteOutcome + adminDb 回读双保险证明工作簿未被删除且仍为 trash。
    const memberDeleteOutcome = await probeMemberWriteOutcome(() =>
      activeMemberDb.query("DELETE $id;", { id: created.workbookRecordId }),
    );
    expect(memberDeleteOutcome).not.toBe("wrote");
    const memberEditOutcome = await probeMemberWriteOutcome(() =>
      activeMemberDb.query(`UPDATE $rowId SET ${created.colKey} = $value;`, {
        rowId: row1RecordId,
        value: `QA_TRASH_MEMBER_EDIT_BLOCKED_${runTag}`,
      }),
    );
    const memberAddOutcome = await probeMemberWriteOutcome(() =>
      activeMemberDb.query(
        `CREATE ${created.tableName} CONTENT { ${created.colKey}: $value };`,
        { value: `QA_TRASH_MEMBER_ADD_BLOCKED_${runTag}` },
      ),
    );
    expect(memberEditOutcome).not.toBe("wrote");
    expect(memberAddOutcome).not.toBe("wrote");
    await activeMemberDb.close();
    memberDb = undefined;

    const [wbStillTrashed] = await adminDb.query<
      [Array<{ id?: unknown; lifecycle?: unknown }>]
    >("SELECT id, lifecycle FROM $id LIMIT 1;", {
      id: created.workbookRecordId,
    });
    expect(
      wbStillTrashed?.[0]?.lifecycle,
      "成员尝试 DELETE 后工作簿必须仍在回收站",
    ).toBe("trash");
    await expect(
      adminDb.query("DELETE $id;", { id: created.workbookRecordId }),
    ).rejects.toThrow(/delete-forbidden/i);

    const rowsAfterTrashFence = await readEntityRows(
      adminDb,
      created.tableName,
      created.colKey,
    );
    assertExactUniqueValues(
      rowsAfterTrashFence,
      expectedFour,
      "回收站围栏后数据校验",
    );
    console.log(
      `[workbook-trash-prod] trashed_fence_rows=${rowsAfterTrashFence.length} member_delete=${memberDeleteOutcome} member_edit=${memberEditOutcome} member_add=${memberAddOutcome}`,
    );

    // 6. 管理员恢复，并核对恢复后 4 行数据完整无重复。
    await adminPage
      .locator(".side-nav .tool-nav")
      .getByRole("button", { name: /^(回收站|Trash)$/u })
      .click();
    await expect(adminPage.locator("#trash-title")).toBeVisible({
      timeout: 20_000,
    });
    const trashItem = adminPage
      .locator(".trash-screen ul li")
      .filter({ hasText: renamedTitle });
    await expect(trashItem).toHaveCount(1, { timeout: 20_000 });
    await expect(trashItem).toBeVisible({ timeout: 20_000 });
    await screenshot(adminPage, testInfo, "workbook-trash-admin.png");
    const contrasts = await adminPage.locator("#trash-title + p").evaluate((subtitle) => {
      const screen = subtitle.closest<HTMLElement>(".trash-screen")!;
      const host = screen.parentElement!;
      const original = host.classList.contains("dark");
      const luminance = (rgb: string) => {
        const components = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(rgb);
        if (!components) throw new Error("WORKBOOK_TRASH_NON_OPAQUE_COLOR");
        return components.slice(1).reduce((sum, value, index) => {
          const c = Number(value) / 255;
          return sum + [0.2126, 0.7152, 0.0722][index]! *
            (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
        }, 0);
      };
      try {
        return [false, true].map(dark => {
          host.classList.toggle("dark", dark);
          const fg = getComputedStyle(subtitle).color;
          const bg = getComputedStyle(screen).backgroundColor;
          const a = luminance(fg);
          const b = luminance(bg);
          return { dark, fg, bg, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) };
        });
      } finally {
        host.classList.toggle("dark", original);
      }
    });
    console.log("[workbook-trash-prod] contrast", JSON.stringify(contrasts));
    expect(contrasts[0]?.bg).not.toBe(contrasts[1]?.bg);
    for (const { ratio } of contrasts) expect(ratio).toBeGreaterThanOrEqual(4.5);
    await trashItem.getByRole("button", { name: /恢复|Restore/ }).click();
    await expect(trashItem).toHaveCount(0, { timeout: 20_000 });

    await adminPage.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
      waitUntil: "domcontentloaded",
    });
    const restoredCard = adminPage
      .locator(".workbook-card")
      .filter({ hasText: renamedTitle });
    await expect(restoredCard).toHaveCount(1, { timeout: 30_000 });
    await restoredCard.locator("button.card-main").click({ timeout: 15_000 });
    await expect(adminPage.locator(".grid-footer")).toBeVisible({
      timeout: 45_000,
    });
    const rowsAfterRestore = await readEntityRows(
      adminDb,
      created.tableName,
      created.colKey,
    );
    assertExactUniqueValues(rowsAfterRestore, expectedFour, "恢复后 4 行校验");
    for (const value of expectedFour) {
      const cellText = adminPage.getByText(value, { exact: true });
      await expect(cellText).toHaveCount(1, { timeout: 20_000 });
      await expect(cellText).toBeVisible({ timeout: 20_000 });
    }
    console.log(
      `[workbook-trash-prod] restored_rows=${rowsAfterRestore.length}`,
    );

    // 7. 运行中的工作流阻止删除场景：只在本轮全新工作簿上造数据。
    await adminPage.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
      waitUntil: "domcontentloaded",
    });
    const blocker = await createNewBlankWorkbook(adminPage, adminDb, createdWorkbookIds);
    expect(blocker.workbookId).not.toBe(created.workbookId);
    await adminDb.query("UPDATE $id SET name = $name;", {
      id: blocker.workbookRecordId,
      name: blockerTitle,
    });

    await adminDb.query(
      `CREATE workflow_run:qa_trash_${runTag} SET kind = 'router', workflow_name = 'qa-trash', run_id = $runId, state = {}, status = 'running', workbook = $workbookId;`,
      { runId: blockerRunId, workbookId: blocker.workbookRecordId },
    );
    await adminPage.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
      waitUntil: "domcontentloaded",
    });
    const blockerCard = adminPage
      .locator(".workbook-card")
      .filter({ hasText: blockerTitle });
    await expect(blockerCard).toHaveCount(1, { timeout: 30_000 });
    // HomeScreen 对 .more-menu 默认设置 opacity: 0 / pointer-events: none，需先 hover 才能点击。
    await blockerCard.hover({ timeout: 10_000 });
    const blockerMoreTrigger = blockerCard.locator(".more-trigger");
    await expect(blockerMoreTrigger).toBeVisible({ timeout: 10_000 });
    await blockerMoreTrigger.click({ timeout: 10_000 });
    const blockerDeleteItem = blockerCard.getByRole("menuitem", {
      name: /删除|Move to Trash/,
    });
    await expect(blockerDeleteItem).toBeVisible({ timeout: 10_000 });
    // WorkspaceScreen.moveToTrash 先弹 window.confirm，确认后调用 workbooksStore.trash()
    // 触发数据库阻断事件，再弹 window.alert 展示阻断原因。
    const blockerDialogs = new Promise<{
      confirmMessage: string;
      alertMessage: string;
    }>((resolve, reject) => {
      let confirmMessage = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        adminPage.off("dialog", onBlockerDialog);
        reject(
          new Error(
            confirmMessage
              ? "已确认删除，但阻止删除提示弹窗（alert）未在 15s 内出现"
              : "移入回收站确认弹窗（confirm）未在 15s 内出现",
          ),
        );
      }, 15_000);
      const onBlockerDialog = async (dialog: import("@playwright/test").Dialog) => {
        if (settled) {
          await dialog.dismiss().catch(() => undefined);
          return;
        }
        if (dialog.type() === "confirm") {
          confirmMessage = dialog.message();
          await dialog.accept();
          return;
        }
        if (dialog.type() === "alert") {
          settled = true;
          clearTimeout(timer);
          adminPage.off("dialog", onBlockerDialog);
          const alertMessage = dialog.message();
          await dialog.accept();
          resolve({ confirmMessage, alertMessage });
          return;
        }
        await dialog.dismiss();
      };
      adminPage.on("dialog", onBlockerDialog);
    });
    await blockerDeleteItem.click({ timeout: 10_000 });
    const { confirmMessage, alertMessage } = await blockerDialogs;
    expect(confirmMessage).toMatch(/移入回收站|Move to Trash/);
    expect(alertMessage).toContain("工作流");
    const [blockerStateRows] = await adminDb.query<[Array<{ lifecycle?: unknown }>]>(
      "SELECT lifecycle FROM $id LIMIT 1;",
      { id: blocker.workbookRecordId },
    );
    expect(blockerStateRows).toHaveLength(1);
    const blockerLifecycle = String(
      blockerStateRows?.[0]?.lifecycle ?? "active",
    );
    expect(blockerLifecycle).toBe("active");
    console.log(
      `[workbook-trash-prod] blocker_workbook=${blocker.workbookId} blocker_lifecycle=${blockerLifecycle}`,
    );

  } finally {
    try {
      if (db && createdWorkbookIds.length) {
        await cleanupAndVerify(db, adminPage, createdWorkbookIds, dataBook,
          [...uiRows, editedRow1, addedRow4], runRecord, blockerRunId);
      }
    } finally {
      await Promise.all([memberDb?.close(), db?.close(), adminContext.close(), memberContext.close()]);
    }
  }
});

async function cleanupAndVerify(
  writer: SurrealDbLike,
  adminPage: Page,
  createdWorkbookIds: readonly string[],
  dataBook: CreatedWorkbookInfo | undefined,
  values: string[],
  runRecord: RecordId,
  blockerRunId: string,
): Promise<void> {
  // 只删除本次创建的模拟运行、带本轮标记的数据。产品禁止硬删工作簿。
  const failures: unknown[] = [];
  const attempt = async (action: () => Promise<void>) => {
    try { await action(); } catch (error) { failures.push(error); }
  };
  await attempt(async () => {
    await writer.query("DELETE $id WHERE run_id = $runId AND workflow_name = 'qa-trash';",
      { id: runRecord, runId: blockerRunId });
  });
  const book = dataBook;
  if (book) {
    await attempt(async () => {
      const { tableName, colKey } = book;
      if (!isSafeEntityTableName(tableName) || !IDENTIFIER_RE.test(colKey)) {
        throw new Error("WORKBOOK_TRASH_UNSAFE_CLEANUP");
      }
      const [bound] = await writer.query<[unknown[]]>(
        "SELECT id FROM $sheet WHERE workbook = $book AND table_name = $table;",
        { sheet: book.sheetRecordId, book: book.workbookRecordId, table: tableName },
      );
      expect(bound).toHaveLength(1);
      await writer.query(`DELETE ${tableName} WHERE ${colKey} IN $values;`,
        { values });
    });
  }
  for (const id of createdWorkbookIds) {
    await attempt(() => moveCreatedWorkbookToTrashIfActive(writer, id));
  }

  // 新的认证连接独立读回，查不到工作簿、未入回收站或残留行均失败。
  const { db: reader } = await openAuthenticatedWorkspaceDb(adminPage, { baseUrl, targetSlug: slug });
  try {
    for (const id of createdWorkbookIds) {
      const [states, sheets] = await reader.query<[string[], string[]]>(
        "SELECT VALUE lifecycle FROM $id; SELECT VALUE table_name FROM sheet WHERE workbook = $id;",
        { id: toRecordId(id) },
      );
      expect(states).toEqual(["trash"]);
      expect(sheets).toHaveLength(1);
      for (const table of sheets) {
        if (!isSafeEntityTableName(table)) throw new Error("WORKBOOK_TRASH_BAD_TABLE_NAME");
        const [rows] = await reader.query<[unknown[]]>(`SELECT id FROM ${table} LIMIT 1;`);
        expect(rows).toEqual([]);
      }
    }
    const [runs] = await reader.query<[unknown[]]>(
      "SELECT id FROM workflow_run WHERE id = $id OR run_id = $runId;",
      { id: runRecord, runId: blockerRunId },
    );
    expect(runs).toEqual([]);
    if (failures.length) throw new AggregateError(failures, "WORKBOOK_TRASH_CLEANUP_FAILED");
    console.log(`[workbook-trash-prod] independent_readback=true trashed=${createdWorkbookIds.length} remaining_rows=0 remaining_runs=0`);
  } finally {
    await reader.close();
  }
}
