import { expect, test, type BrowserContext, type Dialog, type Page } from "@playwright/test";
import { RecordId } from "surrealdb";
import { loginWithPassword } from "../helpers/auth";
import {
  extractWorkbookIdFromUrl,
  formatRecordId,
  isSafeWorkbookId,
} from "../helpers/claims-import";
import {
  decodeJwtPayload,
  openAuthenticatedWorkspaceDb,
  waitForWorkspaceToken,
  type SurrealDbLike,
} from "../helpers/workspace-db";

test.describe.configure({ timeout: 300_000 });
test.skip(
  process.env.QA_WORKBOOK_MENU_LINK_EXPLICIT !== "1",
  "仅限 main 上单项手动派发",
);

const baseUrl = (process.env.QA_BASE_URL ?? "https://l.maplayer.top").replace(
  /\/+$/,
  "",
);
const adminEmail = process.env.QA_WORKBOOK_TRASH_ADMIN_EMAIL?.trim() ?? "";
const adminPassword = process.env.QA_WORKBOOK_TRASH_ADMIN_PASSWORD ?? "";
const memberEmail = process.env.QA_WORKBOOK_TRASH_MEMBER_EMAIL?.trim() ?? "";
const memberPassword = process.env.QA_WORKBOOK_TRASH_MEMBER_PASSWORD ?? "";
const slug = process.env.QA_WORKBOOK_TRASH_WORKSPACE_SLUG?.trim() ?? "";
const LEFTOVER_NAME_RE = /^QA_WBMENU_[a-z0-9]+$/;
const NOOP_MENU_RE =
  /打印|Print|版本历史|Version history|删除工作簿|Delete workbook/u;

interface ActiveWorkbookSummary {
  id: string;
  name: string;
}

function requireProductionConfig(): void {
  if (baseUrl !== "https://l.maplayer.top") {
    throw new Error("WORKBOOK_MENU_LINK_BLOCKED_UNTRUSTED_TARGET");
  }
  if (!/^qa-wbtrash-[a-z0-9-]{1,40}$/.test(slug)) {
    throw new Error("WORKBOOK_MENU_LINK_BLOCKED_BAD_WORKSPACE");
  }
  if (!adminEmail || !adminPassword || !memberEmail || !memberPassword) {
    throw new Error("WORKBOOK_MENU_LINK_BLOCKED_NO_CREDENTIALS");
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

function toWorkbookRecordId(workbookId: string): RecordId {
  if (!isSafeWorkbookId(workbookId)) {
    throw new Error(`WORKBOOK_MENU_LINK_BAD_ID:${workbookId}`);
  }
  return new RecordId("workbook", workbookId.slice("workbook:".length));
}

async function runTimedStep<T>(
  name: string,
  timeoutMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  return test.step(name, async () => {
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `步骤超时（${name}）：超过 ${timeoutMs}ms（实际 ${Date.now() - startedAt}ms）`,
          ),
        );
      }, timeoutMs);
    });
    try {
      const value = await Promise.race([fn(), timeoutPromise]);
      console.log(
        `[workbook-menu-link-prod] step_ok name="${name}" elapsedMs=${Date.now() - startedAt}`,
      );
      return value;
    } catch (error) {
      console.error(
        `[workbook-menu-link-prod] step_fail name="${name}" elapsedMs=${Date.now() - startedAt}`,
      );
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
}

async function loginAs(
  page: Page,
  email: string,
  password: string,
  timeoutMs: number,
): Promise<void> {
  const result = await loginWithPassword(page, email, password, { timeoutMs });
  expect(result.ok, `登录失败：${result.detail}`).toBe(true);
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page.locator(".workspace-name")).toContainText(slug, {
    timeout: 45_000,
  });
}

async function listActiveWorkbooks(
  db: SurrealDbLike,
): Promise<ActiveWorkbookSummary[]> {
  const [rows] = await db.query<[Array<{ id?: unknown; name?: unknown }>]>(
    "SELECT id, name FROM workbook WHERE lifecycle = NONE OR lifecycle = 'active';",
  );
  return (rows ?? [])
    .map((row) => ({
      id: formatRecordId(row.id),
      name: typeof row.name === "string" ? row.name : "",
    }))
    .filter((row) => row.id.length > 0)
    .sort((a, b) => a.id.localeCompare(b.id));
}

async function moveWorkbookToTrashIfActive(
  db: SurrealDbLike,
  workbookId: string,
): Promise<void> {
  if (!isSafeWorkbookId(workbookId)) return;
  const recordId = toWorkbookRecordId(workbookId);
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

async function assertEditorMenu(page: Page, roleLabel: string): Promise<void> {
  const trigger = page.locator(".menu-wrap > button");
  await expect(trigger, `${roleLabel}: 编辑器菜单按钮不可见`).toBeVisible({
    timeout: 15_000,
  });
  await trigger.click({ timeout: 10_000 });
  const menu = page.locator(".menu-pop");
  await expect(menu, `${roleLabel}: 编辑器菜单未展开`).toBeVisible({
    timeout: 10_000,
  });
  const labels = (await page.locator(".menu-pop button").allTextContents()).map(
    (item) => item.trim(),
  );
  expect(labels.length, `${roleLabel}: 编辑器菜单项为空`).toBeGreaterThan(0);
  expect(
    labels.some((label) => /复制链接|Copy link/u.test(label)),
    `${roleLabel}: 编辑器菜单缺少「复制链接」`,
  ).toBe(true);
  expect(
    labels.filter((label) => NOOP_MENU_RE.test(label)),
    `${roleLabel}: 编辑器菜单存在无效项`,
  ).toEqual([]);
  await trigger.click({ timeout: 10_000 });
  await expect(menu).toHaveCount(0, { timeout: 5_000 });
}

async function assertOpenedSameWorkbook(
  page: Page,
  expectedWorkbookId: string,
  expectedWorkbookName: string,
  roleLabel: string,
): Promise<void> {
  const landedWorkbookId = extractWorkbookIdFromUrl(page.url());
  expect(
    landedWorkbookId,
    `${roleLabel}: 打开复制链接后未进入目标工作簿（可能回落首页）`,
  ).toBe(expectedWorkbookId);
  await expect(
    page.locator(".grid-footer"),
    `${roleLabel}: 目标工作簿表格未加载完成`,
  ).toBeVisible({ timeout: 40_000 });
  await expect(
    page.locator("button.title-button").first(),
    `${roleLabel}: 打开的工作簿名称不匹配`,
  ).toContainText(expectedWorkbookName, { timeout: 15_000 });
}

async function moveCardToTrashViaUi(page: Page, name: string): Promise<void> {
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
    waitUntil: "domcontentloaded",
  });
  const card = page.locator(".workbook-card").filter({ hasText: name });
  await expect(card, "测试工作簿卡片未唯一找到，清理未完成").toHaveCount(1, {
    timeout: 25_000,
  });
  // HomeScreen 对 .more-menu 默认设置 opacity: 0 / pointer-events: none，需先 hover 才能点击。
  await card.hover({ timeout: 10_000 });
  const moreTrigger = card.locator(".more-trigger");
  await expect(moreTrigger, "卡片更多操作按钮不可见").toBeVisible({
    timeout: 10_000,
  });
  await moreTrigger.click({ timeout: 10_000 });
  const item = card.getByRole("menuitem", { name: /删除|Move to Trash/ });
  await expect(item, "测试工作簿删除入口未找到，清理未完成").toHaveCount(1, {
    timeout: 10_000,
  });
  await expect(item).toBeVisible({ timeout: 10_000 });
  let onDialog!: (value: Dialog) => Promise<void>;
  const dialog = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      page.off("dialog", onDialog);
      reject(new Error("确认删除弹窗未在 10s 内出现"));
    }, 10_000);
    onDialog = async (value: Dialog) => {
      clearTimeout(timer);
      try {
        await value.accept();
        resolve();
      } catch (err) {
        reject(err);
      }
    };
    page.once("dialog", onDialog);
  });
  try {
    await item.click({ timeout: 10_000 });
    await dialog;
  } finally {
    page.off("dialog", onDialog);
  }
  await expect(card, "测试工作簿仍存在，未从首页移除").toHaveCount(0, {
    timeout: 25_000,
  });
}

test("workbook menu link: open the copied full link unchanged and hide noop items", async ({
  browser,
}) => {
  requireProductionConfig();
  const adminContext: BrowserContext = await browser.newContext({
    locale: "zh-CN",
    viewport: { width: 1440, height: 1000 },
  });
  await adminContext.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: "https://l.maplayer.top",
  });
  const adminPage = await adminContext.newPage();
  let adminDb: SurrealDbLike | undefined;
  let memberContext: BrowserContext | undefined;
  let createdWorkbookId = "";
  let workbookName = "";
  let expectedPath = "";
  let copied = "";
  let nonTargetSnapshot: ActiveWorkbookSummary[] = [];

  try {
    adminDb = await runTimedStep(
      "1. 管理员登录并进入目标工作区",
      90_000,
      async () => {
        await loginAs(adminPage, adminEmail, adminPassword, 60_000);
        const opened = await openAuthenticatedWorkspaceDb(adminPage, {
          baseUrl,
          targetSlug: slug,
        });
        return opened.db;
      },
    );
    const db = adminDb;

    await runTimedStep(
      "2. 只读核对活跃工作簿并仅清理 QA_WBMENU_ 历史残留",
      45_000,
      async () => {
        const active = await listActiveWorkbooks(db);
        const matched = active.filter((wb) => LEFTOVER_NAME_RE.test(wb.name));
        nonTargetSnapshot = active.filter(
          (wb) => !LEFTOVER_NAME_RE.test(wb.name),
        );
        console.log(
          `[workbook-menu-link-prod] leftover_audit rule=^QA_WBMENU_[a-z0-9]+$ active_total=${active.length} matched=${matched.length} matched_names=${matched.map((item) => item.name).join(",") || "(none)"} non_target=${nonTargetSnapshot.length}`,
        );
        for (const leftover of matched) {
          await moveWorkbookToTrashIfActive(db, leftover.id);
        }
        const after = await listActiveWorkbooks(db);
        const remainingMatched = after.filter((wb) =>
          LEFTOVER_NAME_RE.test(wb.name),
        );
        expect(
          remainingMatched,
          "历史 QA_WBMENU_ 残留工作簿未全部移出活跃列表",
        ).toEqual([]);
        expect(after, "清理历史残留时不得影响非本测试工作簿").toEqual(
          nonTargetSnapshot,
        );
        console.log(
          `[workbook-menu-link-prod] leftover_cleaned=${matched.length}`,
        );
      },
    );

    await runTimedStep(
      "3. 管理员新建空白工作簿并重命名",
      60_000,
      async () => {
        const createBtn = adminPage.locator("button.qa.qa-brand");
        await expect(createBtn).toBeVisible({ timeout: 20_000 });
        await expect(createBtn).toBeEnabled({ timeout: 30_000 });
        await createBtn.click({ timeout: 10_000 });
        await expect
          .poll(() => extractWorkbookIdFromUrl(adminPage.url()), {
            timeout: 40_000,
          })
          .not.toBeNull();
        createdWorkbookId = extractWorkbookIdFromUrl(adminPage.url()) ?? "";
        if (!isSafeWorkbookId(createdWorkbookId)) {
          throw new Error("WORKBOOK_MENU_LINK_CREATED_ID_INVALID");
        }
        await expect(adminPage.locator(".grid-footer")).toBeVisible({
          timeout: 40_000,
        });
        const titleButton = adminPage.locator("button.title-button").first();
        await expect(titleButton).toBeVisible({ timeout: 15_000 });
        await adminPage
          .getByRole("button", { name: /重命名工作簿|Rename workbook/ })
          .click({ timeout: 10_000 });
        const input = adminPage.locator("input.title-input");
        await expect(input).toBeVisible({ timeout: 5_000 });
        workbookName = `QA_WBMENU_${Date.now().toString(36)}`;
        await input.fill(workbookName);
        await input.press("Enter");
        await expect(titleButton).toContainText(workbookName, {
          timeout: 20_000,
        });
        expectedPath = new URL(adminPage.url()).pathname;
        console.log(
          `[workbook-menu-link-prod] created=${createdWorkbookId} name=${workbookName}`,
        );
      },
    );

    await runTimedStep(
      "4. 管理员核对编辑器菜单无无效项",
      20_000,
      async () => {
        await assertEditorMenu(adminPage, "admin");
      },
    );

    await runTimedStep(
      "5. 管理员复制工作簿链接并校验格式",
      45_000,
      async () => {
        const source = new URL(adminPage.url());
        source.search = "?qa=workbook-menu";
        source.hash = "#qa-anchor";
        await adminPage.goto(source.toString(), {
          waitUntil: "domcontentloaded",
        });
        await expect(adminPage.locator(".grid-footer")).toBeVisible({
          timeout: 35_000,
        });
        await adminPage.locator(".menu-wrap > button").click({ timeout: 10_000 });
        let onCopyDialog!: (dialog: Dialog) => Promise<void>;
        const alertHandled = new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            adminPage.off("dialog", onCopyDialog);
            resolve();
          }, 5_000);
          onCopyDialog = async (dialog: Dialog) => {
            clearTimeout(timer);
            await dialog.accept().catch(() => undefined);
            resolve();
          };
          adminPage.once("dialog", onCopyDialog);
        });
        try {
          await adminPage
            .getByRole("button", { name: /复制链接|Copy link/ })
            .click({ timeout: 10_000 });
          await alertHandled;
        } finally {
          adminPage.off("dialog", onCopyDialog);
        }
        copied = await adminPage.evaluate(() => navigator.clipboard.readText());
        expect(copied, "剪贴板未读取到复制链接").not.toBe("");
        const copiedUrl = new URL(copied);
        expect(copiedUrl.origin, "复制链接 origin 不符").toBe(baseUrl);
        expect(copiedUrl.pathname, "复制链接 pathname 与当前工作簿不符").toBe(
          expectedPath,
        );
        expect(
          extractWorkbookIdFromUrl(copied),
          "复制链接无法解析为同一工作簿 ID",
        ).toBe(createdWorkbookId);
        // 不得把完整链接或查询/锚点参数写入日志或报错。
        expect(
          copiedUrl.search === "" && copiedUrl.hash === "",
          "复制链接应剥离临时查询与锚点参数",
        ).toBe(true);
        console.log(
          "[workbook-menu-link-prod] copied_link_verified=true origin_match=true path_match=true params_stripped=true",
        );
      },
    );

    await runTimedStep(
      "6. 管理员新标签页原样打开复制链接并核对菜单",
      60_000,
      async () => {
        const opened = await adminContext.newPage();
        try {
          await opened.goto(copied, { waitUntil: "domcontentloaded" });
          await assertOpenedSameWorkbook(
            opened,
            createdWorkbookId,
            workbookName,
            "admin-reopen",
          );
          await assertEditorMenu(opened, "admin-reopen");
        } finally {
          await opened.close();
        }
      },
    );

    await runTimedStep(
      "7. 普通成员独立会话原样打开同一复制链接并核对菜单",
      90_000,
      async () => {
        // 必须使用完全独立的 BrowserContext，避免复用管理员 IdP cookie。
        memberContext = await browser.newContext({
          locale: "zh-CN",
          viewport: { width: 1440, height: 1000 },
        });
        const memberPage = await memberContext.newPage();
        await loginAs(memberPage, memberEmail, memberPassword, 50_000);
        const memberToken = await waitForWorkspaceToken(memberPage, {
          baseUrl,
          targetSlug: slug,
          timeoutMs: 30_000,
        });
        const memberAc = classifyTokenAc(memberToken.token);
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
              exactTrash: /^(回收站|Trash)$/u.test(
                (node.textContent ?? "").trim(),
              ),
            })),
          );
        const trashBtnCount = broadTrashMatches.length;
        console.log(
          `[workbook-menu-link-prod] member_role_probe ac=${memberAc} same_email=${sameEmail} trash_btn_count=${trashBtnCount} broad_matches=${JSON.stringify(broadTrashMatches)}`,
        );
        expect(
          memberAc,
          `普通成员测试账号在目标工作区的 token ac=${memberAc}（same_email=${sameEmail}），预期为 participant`,
        ).toBe("participant");
        await expect(
          memberPage
            .locator(".side-nav .tool-nav")
            .getByRole("button", { name: /^(回收站|Trash)$/u }),
          "普通成员会话不应看到管理员回收站入口（疑似串用管理员会话）",
        ).toHaveCount(0, { timeout: 10_000 });
        await memberPage.goto(copied, { waitUntil: "domcontentloaded" });
        await assertOpenedSameWorkbook(
          memberPage,
          createdWorkbookId,
          workbookName,
          "member",
        );
        await assertEditorMenu(memberPage, "member");
        await memberContext.close();
        memberContext = undefined;
      },
    );

    await runTimedStep(
      "8. 管理员通过首页菜单删除测试工作簿并复核清理",
      60_000,
      async () => {
        await moveCardToTrashViaUi(adminPage, workbookName);
        const [wbRows] = await db.query<[Array<{ lifecycle?: unknown }>]>(
          "SELECT lifecycle FROM $id LIMIT 1;",
          { id: toWorkbookRecordId(createdWorkbookId) },
        );
        expect(wbRows?.[0]?.lifecycle, "测试工作簿未进入回收站").toBe("trash");
        const activeAfter = await listActiveWorkbooks(db);
        expect(
          activeAfter.filter((wb) => LEFTOVER_NAME_RE.test(wb.name)),
          "活跃列表中仍存在 QA_WBMENU_ 工作簿",
        ).toEqual([]);
        expect(
          activeAfter,
          "测试结束后的非目标工作簿快照发生变化",
        ).toEqual(nonTargetSnapshot);
        createdWorkbookId = "";
        console.log(
          `[workbook-menu-link-prod] cleanup_verified=true non_target_unchanged=${activeAfter.length}`,
        );
      },
    );
  } finally {
    if (memberContext) {
      await memberContext.close().catch(() => undefined);
    }
    if (adminDb) {
      if (createdWorkbookId) {
        await moveWorkbookToTrashIfActive(adminDb, createdWorkbookId).catch(
          () => undefined,
        );
      }
      await adminDb.close().catch(() => undefined);
    }
    await adminContext.close().catch(() => undefined);
  }
});
