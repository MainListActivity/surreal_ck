# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: items/synth-monitor.spec.ts >> synth: 登录后写读删全链路（zh）
- Location: e2e/prod-qa/items/synth-monitor.spec.ts:59:1

# Error details

```
Error: IdP 登录失败：IdP 拒绝登录（表单显示错误，可能是凭证错误或账号未激活）

expect(received).toBe(expected) // Object.is equality

Expected: true
Received: false
```

# Page snapshot

```yaml
- generic [ref=f1e3]:
  - generic [ref=f1e4]:
    - generic [ref=f1e12]:
      - generic [ref=f1e13]: 吉吉
      - generic [ref=f1e14]: 身份认证
    - generic [ref=f1e15]:
      - heading "一次登录 畅行工作区" [level=2] [ref=f1e16]: 一次登录畅行工作区
      - paragraph [ref=f1e17]: 密码、邮箱链接或通行密钥，选择你习惯的方式安全登入。
    - generic [ref=f1e19]:
      - generic [ref=f1e20]: 吉
      - generic [ref=f1e21]:
        - generic [ref=f1e22]: 继续登录到
        - generic [ref=f1e23]: 吉吉
  - generic [ref=f1e24]:
    - generic [ref=f1e25]:
      - generic [ref=f1e26]: 登录
      - heading "欢迎回来" [level=1] [ref=f1e27]
      - paragraph [ref=f1e28]: 选择一种方式登录以继续。
    - generic [ref=f1e31]:
      - alert [ref=f1e32]:
        - generic [ref=f1e33]: ✕ 用户名或密码错误
      - generic [ref=f1e34]: 用户名或邮箱
      - textbox "用户名或邮箱" [ref=f1e36]:
        - /placeholder: alice@example.com
        - text: ***
      - generic [ref=f1e37]:
        - generic [ref=f1e38]: 密码
        - link "忘记密码？" [ref=f1e39] [cursor=pointer]:
          - /url: "#"
      - generic [ref=f1e40]:
        - textbox "密码" [ref=f1e41]:
          - /placeholder: ••••••••••
          - text: ***
        - button "显示" [ref=f1e42] [cursor=pointer]
      - button "登录" [ref=f1e43] [cursor=pointer]
      - generic [ref=f1e44]:
        - text: 还没有账号？
        - button "注册" [ref=f1e45] [cursor=pointer]
```

# Test source

```ts
  17  |   homeToGrid: 45_000,
  18  |   writeVisible: 30_000,
  19  |   refreshVisible: 30_000,
  20  |   deleteGone: 20_000,
  21  | } as const;
  22  | 
  23  | interface StepTiming {
  24  |   step: string;
  25  |   ms: number;
  26  |   budgetMs: number;
  27  | }
  28  | 
  29  | const timings: StepTiming[] = [];
  30  | 
  31  | function recordStep(step: string, startedAt: number, budgetMs: number): void {
  32  |   const ms = Date.now() - startedAt;
  33  |   timings.push({ step, ms, budgetMs });
  34  |   expect(
  35  |     ms,
  36  |     `步骤「${step}」耗时 ${ms}ms 超过上限 ${budgetMs}ms`,
  37  |   ).toBeLessThanOrEqual(budgetMs);
  38  | }
  39  | 
  40  | // 机器可读摘要：workflow 告警文案与报告引用。
  41  | function flushSummary(): void {
  42  |   const out = process.env.QA_SYNTH_SUMMARY;
  43  |   if (!out) return;
  44  |   appendFileSync(
  45  |     out,
  46  |     `${JSON.stringify({ locale: LOCALE, timings, at: new Date().toISOString() })}\n`,
  47  |     "utf8",
  48  |   );
  49  | }
  50  | 
  51  | async function shot(page: import("@playwright/test").Page, testInfo: import("@playwright/test").TestInfo, name: string): Promise<void> {
  52  |   // 成功路径也留截图：artifact 审查要求中文可读的关键步骤证据。
  53  |   // outputPath 落进 test-results（artifact 打包路径），并 attach 进报告。
  54  |   const target = testInfo.outputPath(name);
  55  |   await page.screenshot({ path: target, fullPage: false });
  56  |   await testInfo.attach(name, { path: target, contentType: "image/png" });
  57  | }
  58  | 
  59  | test(`synth: 登录后写读删全链路（${LOCALE}）`, async ({ page }, testInfo) => {
  60  |   test.setTimeout(300_000);
  61  |   const env = qaEnv();
  62  |   if (!hasLoginCredentials(env)) {
  63  |     testInfo.skip(true, "缺少 QA_LOGIN_EMAIL / QA_LOGIN_PASSWORD（运行时环境变量，不入库）");
  64  |   }
  65  |   const consoleErrors = collectConsoleErrors(page);
  66  |   const t0 = Date.now();
  67  | 
  68  |   // 截图打码账号邮箱：artifact 对仓库协作者可见。init script 在每次导航后重建
  69  |   // MutationObserver，把文本节点里的邮箱与 @ 前本地部分（含个人身份前缀）替换为打码占位——
  70  |   // 成功截图与失败自动截图都不含邮箱明文。input 的 value 不是文本节点，不影响登录输入。
  71  |   const emailSecret = env.email!;
  72  |   const emailLocal = emailSecret.split("@")[0]!;
  73  |   // 反转传入、浏览器端复原：addInitScript 的参数会序列化进 trace 元数据，
  74  |   // 明文传入等于把邮箱写进 trace。反转后全文不以连续形式出现。
  75  |   const reversed = (s: string) => [...s].reverse().join("");
  76  |   await page.context().addInitScript(
  77  |     ({ fullRev, localRev }: { fullRev: string; localRev: string }) => {
  78  |       const unreverse = (s: string) => [...s].reverse().join("");
  79  |       const full = unreverse(fullRev);
  80  |       const local = unreverse(localRev);
  81  |       const MASK = "qa-synth·已打码";
  82  |       const scrub = (root: Node) => {
  83  |         const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  84  |         const nodes: Text[] = [];
  85  |         let n = walker.nextNode();
  86  |         while (n) {
  87  |           nodes.push(n as Text);
  88  |           n = walker.nextNode();
  89  |         }
  90  |         for (const t of nodes) {
  91  |           if (t.data.includes(full) || t.data.includes(local)) {
  92  |             t.data = t.data.split(full).join(MASK).split(local).join(MASK);
  93  |           }
  94  |         }
  95  |       };
  96  |       const install = () => {
  97  |         scrub(document.documentElement);
  98  |         new MutationObserver((muts) => {
  99  |           for (const m of muts) for (const node of Array.from(m.addedNodes)) scrub(node);
  100 |         }).observe(document.documentElement, { childList: true, subtree: true });
  101 |       };
  102 |       if (document.documentElement) install();
  103 |       else document.addEventListener("DOMContentLoaded", install, { once: true });
  104 |     },
  105 |     { fullRev: reversed(emailSecret), localRev: reversed(emailLocal) },
  106 |   );
  107 | 
  108 |   // en 走 cookie 偏好（应用语言由 mp_lang cookie 决定，默认 zh）——登录前就设置，整遍流程都是英文。
  109 |   if (LOCALE === "en") {
  110 |     await page.context().addCookies([
  111 |       { name: "mp_lang", value: "en", url: env.baseUrl },
  112 |     ]);
  113 |   }
  114 | 
  115 |   // 登录（含耗时断言在 loginWithPassword 超时上限内；这里再记一次预算）
  116 |   const loginResult = await loginWithPassword(page, env.email!, env.password!, { timeoutMs: STEP_BUDGET_MS.login });
> 117 |   expect(loginResult.ok, `IdP 登录失败：${loginResult.detail}`).toBe(true);
      |                                                            ^ Error: IdP 登录失败：IdP 拒绝登录（表单显示错误，可能是凭证错误或账号未激活）
  118 |   recordStep("login", t0, STEP_BUDGET_MS.login);
  119 | 
  120 |   // 进入 QA 工作区：登录落地即在当前工作区；配置了 slug 时核对工作区名可读。
  121 |   await page.waitForTimeout(3_000);
  122 |   const gridStepStart = Date.now();
  123 | 
  124 |   // 打开首个工作簿；没有则创建空白工作簿（首次运行后该工作簿留在 QA 工作区复用，
  125 |   // 每天只写删一行——不积累污染）。创建路径本身也是被监控的产品能力。
  126 |   const workbookEntry = page
  127 |     .locator('[data-testid*="workbook"], .workbook-card, .doc-card, a[href*="workbook"]')
  128 |     .first();
  129 |   await page.waitForTimeout(4_000);
  130 |   if ((await workbookEntry.count()) === 0) {
  131 |     const createBlank = page.locator("button.qa-brand");
  132 |     await expect(createBlank, "首页应有「新建空白工作簿」按钮").toBeVisible({ timeout: 15_000 });
  133 |     await createBlank.click();
  134 |   } else {
  135 |     await workbookEntry.click();
  136 |   }
  137 | 
  138 |   // 网格出现：锚定网格底部「添加新记录」按钮（它在网格挂载后才渲染）。
  139 |   // 注意 RevoGrid 的 revogr-data 是自定义元素而非 class；行头格带 .disabled，
  140 |   // 数据行用 :has(.rgCell:not(.disabled)) 区分；行数以行头编号单元格计。
  141 |   const gridShell = page.locator(".grid-shell");
  142 |   const addRow = page.locator("button.grid-footer");
  143 |   await expect(addRow, "工作簿打开后应渲染网格（底部「添加新记录」按钮可见）").toBeVisible({ timeout: 30_000 });
  144 |   recordStep("homeToGrid", gridStepStart, STEP_BUDGET_MS.homeToGrid);
  145 |   await shot(page, testInfo, `01-grid-opened-${LOCALE}.png`);
  146 | 
  147 |   // 写一行：底部「添加新记录」追加空行，然后在首行数据单元格写入标记值
  148 |   const marker = `QA_SYNTH_${Date.now()}`;
  149 |   const rowNumLocator = page.locator(".grid-row-head__num");
  150 |   const rowsBefore = await rowNumLocator.count();
  151 |   await addRow.click();
  152 | 
  153 |   // 新行追加在末尾（草稿行渲染有延迟，条件等待而非固定 sleep）
  154 |   const writeStart = Date.now();
  155 |   await expect(
  156 |     rowNumLocator,
  157 |     `追加后行数应从 ${rowsBefore} 增加`,
  158 |   ).toHaveCount(rowsBefore + 1, { timeout: 15_000 });
  159 |   const dataRows = page.locator('.rgRow:has(.rgCell:not(.disabled))');
  160 |   const newRowCell = dataRows.last().locator('.rgCell:not(.disabled)').first();
  161 |   await newRowCell.dblclick();
  162 |   await page.waitForTimeout(500);
  163 |   const editor = page.locator("revogr-data input, revogr-data textarea, revo-grid input, revo-grid textarea").first();
  164 |   await expect(editor, "新行首格应进入编辑态").toBeVisible({ timeout: 5_000 });
  165 |   await editor.fill(marker);
  166 |   await page.keyboard.press("Enter");
  167 | 
  168 |   // 网格内可见
  169 |   await expect(
  170 |     gridShell.locator(`text=${marker}`).first(),
  171 |     `写入的标记值「${marker}」应在网格中可见`,
  172 |   ).toBeVisible({ timeout: 15_000 });
  173 |   recordStep("writeVisible", writeStart, STEP_BUDGET_MS.writeVisible);
  174 |   await shot(page, testInfo, `02-row-written-${LOCALE}.png`);
  175 | 
  176 |   // 刷新后仍可见（持久化实证）
  177 |   const refreshStart = Date.now();
  178 |   await page.reload({ waitUntil: "domcontentloaded" });
  179 |   await expect(page.locator("button.grid-footer"), "刷新后网格应重新渲染").toBeVisible({ timeout: 30_000 });
  180 |   await expect(
  181 |     gridShell.locator(`text=${marker}`).first(),
  182 |     `刷新后标记值「${marker}」应仍然可见（已持久化）`,
  183 |   ).toBeVisible({ timeout: 20_000 });
  184 |   recordStep("refreshVisible", refreshStart, STEP_BUDGET_MS.refreshVisible);
  185 |   await shot(page, testInfo, `03-after-refresh-${LOCALE}.png`);
  186 | 
  187 |   // 删除该行：右键行内单元格 → 菜单「删除记录」
  188 |   const deleteStart = Date.now();
  189 |   const markerCell = gridShell.locator(`.rgCell:has-text("${marker}")`).first();
  190 |   await markerCell.click({ button: "right" });
  191 |   const menuDelete = page.locator('.row-menu [role="menuitem"].danger, .row-menu button.danger');
  192 |   await expect(menuDelete, "右键菜单应有删除项").toBeVisible({ timeout: 5_000 });
  193 |   await menuDelete.click();
  194 |   await expect(
  195 |     gridShell.locator(`text=${marker}`),
  196 |     "删除后标记行应消失",
  197 |   ).toHaveCount(0, { timeout: 15_000 });
  198 |   recordStep("deleteGone", deleteStart, STEP_BUDGET_MS.deleteGone);
  199 |   await shot(page, testInfo, `04-row-deleted-${LOCALE}.png`);
  200 | 
  201 |   // 噪声过滤：favicon；以及实时连接终止竞争（logout/导航/in-flight 请求撞断线，
  202 |   // 自动化高频操作比真人更容易触发；断线续读本身由 reconnect-resume 验收项覆盖）。
  203 |   const isNoise = (e: string) =>
  204 |     e.includes("favicon") || e.includes("CallTerminatedError") || e.includes("connection was closed") || e.includes("加载工作簿列表失败");
  205 |   const preLogoutCount = consoleErrors.length;
  206 |   const preLogoutErrors = consoleErrors.filter((e) => !isNoise(e));
  207 | 
  208 |   // 退出登录：回首页点「退出登录/Sign out」
  209 |   await page.goto(`${env.baseUrl}/`, { waitUntil: "domcontentloaded" });
  210 |   await page.waitForTimeout(2_000);
  211 |   const logoutButton = page.locator(".account-actions button").last();
  212 |   await expect(logoutButton, "首页账号区应有退出按钮").toBeVisible({ timeout: 15_000 });
  213 |   await logoutButton.click();
  214 |   await page.waitForTimeout(2_000);
  215 | 
  216 |   expect(
  217 |     preLogoutErrors,
```