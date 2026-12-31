import { afterEach, describe, expect, test } from "bun:test";
import { browserCaseZone, calendarConfirmation } from "./case-calendar";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DateTime, RecordId, Surreal } from "surrealdb";
import { CloseBoundedWebSocket } from "../../test-utils/close-bounded-websocket";
import { compile } from "svelte/compiler";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import {
  convertCaseToLiquidation, listCourtRulings, loadBankruptcyCase, loadLatestPublishedFilingAnnouncement,
  publishedCalendarDates, saveBankruptcyCase, saveCourtRuling,
} from "./bankruptcy-case";
import { buildCaseDossier, evaluateCaseDossierAudit, type CaseDossierAuditFacts } from "./case-dossier-export";
import { listEstateAssets, removeEstateEntry } from "./estate-ledger";
import { loadReorgExecution, saveReorgInvestor, syncForfeitedDepositToEstateAsset } from "./reorg-execution";
import { createBrowserConn, type SurrealConn } from "./surreal";

const time = new DateTime("2026-12-03T00:00:00Z");
const closure = { ruling_type: "closure" } as const;
const assetId = new RecordId("estate_asset", "deposit");
const allocation = (batch_name: string, payout_status: CaseDossierAuditFacts["distributions"][number]["payout_status"],
  allocated_amount: number, parent_batch_name?: string) => ({ batch_name, payout_status, allocated_amount, parent_batch_name, disposition: "payable" as const });

const balanced: CaseDossierAuditFacts = {
  requirePartnerApproval: true,
  pendingApprovalDrafts: 0,
  claims: [{ status: "submitted", portal_stage: "decision_published", decision: {
    drafted_by: "经办人", approved_by: "独立复核人", approved_at: time, approval_draft_id: new RecordId("claim_decision_draft", "approved"),
  } }, { status: "draft" }],
  objections: [{ status: "withdrawn", lawsuit_case_no: "（2026）确权终结" }],
  investors: [{ status: "defaulted", deposit_amount: 20.2, deposit_disposition: "forfeited_to_estate",
    deposit_disposition_amount: 20.2, linked_estate_asset_id: assetId }],
  assets: [
    { id: assetId, status: "realized", category: "cash", realized_net_value: 20.2 },
    { id: new RecordId("estate_asset", "cash"), status: "realized", category: "cash", realized_net_value: 100.1 },
    { id: new RecordId("estate_asset", "auction"), status: "auctioning", category: "equipment", realized_net_value: 500 },
  ],
  expenses: [{ amount: 10.01, paid: true }, { amount: 50, paid: false }],
  distributions: [
    allocation("原批次", "paid", 65.09), allocation("原批次", "released", 15.2), allocation("原批次", "forfeited", 30),
    allocation("追加", "paid", 30, "原批次"), { ...allocation("原批次", "pending", 0), disposition: "subordinated_zero" },
  ],
  rulings: [closure],
  markdownBody: "已核对 PAY2-〔尾号 0301〕及 ¥123456789012345.00",
};

describe("全案卷宗独立复核", () => {
  test("六项通过，已冲回金额只通过追加行计入实支", () => {
    const audit = evaluateCaseDossierAudit(balanced);
    expect(audit.map(({ status }) => status)).toEqual(Array(6).fill("pass"));
    expect(audit.find(({ key }) => key === "distribution_balance")?.summary).toContain("已划付、解付及尚在提存合计 ¥110.29，差额 ¥0.00");
  });

  test("分别报出待审、未结、未闭环、分位差额、遗留提存及隐私警示", () => {
    const audit = evaluateCaseDossierAudit({
      ...balanced,
      pendingApprovalDrafts: 1,
      claims: [...balanced.claims, { status: "submitted", portal_stage: "under_review" }, { status: "closed" }],
      objections: [{ status: "pending" }, { status: "litigation_pending", lawsuit_case_no: "未结案号" }],
      investors: [
        { status: "defaulted", deposit_amount: 20 },
        { status: "defaulted", deposit_amount: 20, deposit_disposition: "forfeited_to_estate",
          deposit_disposition_amount: 20, linked_estate_asset_id: new RecordId("estate_asset", "deleted") },
        { ...balanced.investors[0]!, deposit_disposition_amount: 15 },
      ],
      distributions: [...balanced.distributions.slice(0, 3), allocation("追加", "escrowed", 29.99, "原批次")],
      rulings: [],
      markdownBody: "完整证件 32010219880512001X 与 91320100MA01HC001X",
    });
    expect(audit.map(({ status }) => status)).toEqual(Array(6).fill("warn"));
    expect(audit.map(({ summary }) => summary)).toEqual([
      expect.stringContaining("待审批拟稿 1 笔，未形成有效结论 1 笔，缺少独立复核 1 笔"),
      expect.stringContaining("未结异议 2 笔，未结诉讼 1 笔"),
      expect.stringContaining("3 家投资人"),
      expect.stringContaining("合计 ¥110.28，差额 ¥0.01"),
      expect.stringContaining("尚在提存 1 行，已冲回 ¥30.00，已登记追加 ¥29.99，未平源批次 1 个"),
      expect.stringContaining("缺少终结裁定，卷宗正文仍疑似含完整证件或账号"),
    ]);
  });

  test("全案金额相等时仍检查源批次，保留旧案已确认状态", () => {
    const audit = evaluateCaseDossierAudit({
      ...balanced, requirePartnerApproval: false, claims: [{ status: "closed" }],
      distributions: [...balanced.distributions.slice(0, 3), allocation("追加", "paid", 30, "无冲回的批次")],
    });
    expect(audit.filter(({ status }) => status === "warn").map(({ key }) => key)).toEqual(["escrow_reconciliation"]);
    expect(audit.find(({ key }) => key === "escrow_reconciliation")?.summary).toContain("未平源批次 2 个");
  });

  test.each(["110105194912310", "32010219880512001X", "91320100MA01HC001X", "６２２２０２０２１２３４５６７８９０１"])(
    "已有终结裁定时独立识别遗漏的敏感编号 %s", (markdownBody) => {
      expect(evaluateCaseDossierAudit({ ...balanced, markdownBody }).at(-1)).toMatchObject({ key: "closure_privacy", status: "warn" });
    },
  );
});

describe("Markdown 卷宗与组件", () => {
  test("保留数字批次前缀，遮盖原始证件与回单，逐行附上对应的冲回凭证", async () => {
    const distribution = {
      ...allocation("首轮", "released", 10), line_no: 1, creditor_name: "债权人", identity_hint: "尾号 9999",
      priority_tier: "第三顺位·普通", confirmed_amount: 30, is_disputed_reserve: true, updated_at: time,
    };
    const privateText = "身份证号码 32010219880512001X，信用代码 91320100MA01HC001X，银行账号 62220 20212 345678901，原单 12345678";
    const submissions = [{
      id: new RecordId("claim_submission", "synthetic9001"), creditor_name: "当前受让人", portal_stage: "decision_published", status: "submitted",
      is_late_supplement: true, supplement_fee_status: "waived", paper_received: "2026-11-30", paper_check: "exception",
      transfers: [{ original_creditor_name: "原债权人", transferee_name: "当前受让人", notice_date: "2026-11-30" }],
      decision: { ...balanced.claims[0]!.decision, version: 2, confirmed_principal: 10, confirmed_interest: 0.1, confirmed_penalty: 0.2, unconfirmed_amount: 1.1 },
    }];
    const results: [string, unknown[]][] = [
      ["SELECT * FROM bankruptcy_case:current", [{ case_name: "某破产案件", procedure_type: "liquidation", updated_at: time }]],
      ["FROM court_ruling ORDER BY", [{ ...closure, ruling_number: "测试裁定", ruled_at: "2026-12-03", summary: privateText }]],
      ["AS transfers", submissions],
      ["FROM distribution_batch_item ORDER BY", [
        { ...distribution, receipt_no: "REL2-20261203-01", escrow_receipt_no: "ESC2-20261203-01" },
        { ...distribution, line_no: 2, payout_status: "forfeited", receipt_no: "FORF-20261203-08" },
        { ...distribution, line_no: 3, payout_status: "forfeited", receipt_no: "FORF2-20261203-01" },
        { ...distribution, batch_name: "另一源批次", payout_status: "forfeited", receipt_no: "FORF-20261203-99" },
        { ...distribution, is_disputed_reserve: false, batch_name: "二次追加", parent_batch_name: "首轮", payout_status: "paid", receipt_no: "PAY2-20261203-01" },
      ]],
    ];
    const conn: Pick<SurrealConn, "query"> = { async query<T>(sql: string) {
      return (results.find(([query]) => sql.includes(query))?.[1] ?? []) as T[];
    } };
    const { content, audit } = await buildCaseDossier(conn, time.toDate());
    for (const prefix of ["PAY2", "ESC2", "REL2", "FORF2"]) expect(content).toContain(`${prefix}-〔尾号 0301〕`);
    for (const raw of ["20261203-01", "32010219880512001X", "91320100MA01HC001X", "62220 20212 345678901", "12345678", "synthetic9001"]) {
      expect(content).not.toContain(raw);
    }
    expect(content).toContain("| CLM-〔尾号 9001〕 | 当前受让人 | 原债权人 → 当前受让人（通知 2026-11-30） | 2 | 已四眼复核 | ¥10.30 | ¥1.10 | 免收 | 未经第二人复核 |");
    expect(content).toContain("判后解付（已确认份额）");
    expect(content).toContain("第119条争议预留冲回追加池");
    const appended = content.split("\n").find((line) => line.startsWith("| 二次追加 |"));
    expect(appended).toContain("冲回凭证溯源：FORF-〔尾号 0308〕、FORF2-〔尾号 0301〕");
    expect(appended).not.toContain("0399");
    expect(content).toContain("## 十、全案账实勾稽与合规核验清单");
    expect(audit.at(-1)?.status).toBe("pass");
  });

  test("案件面板编译并接入公告跳转、清算收尾和结案核验", () => {
    const files = ["../components/BankruptcyCasePanel.svelte", "../components/ReorgExecutionPanel.svelte",
      "../components/EstateAssetsPanel.svelte", "../features/case/CaseWorkbenchScreen.svelte"];
    const [master, reorg, assets, workbench] = files.map((path) => {
      const source = readFileSync(new URL(path, import.meta.url), "utf8");
      expect(compile(source, { filename: path, generate: "client" }).warnings).toEqual([]);
      return source;
    });
    expect(master).toContain("bind:value={caseDraft.supplement_fee_standard}");
    expect(reorg).toContain("{@render reorgConversionHistory(conversions, $bankruptcyCaseCatalog.messages, money)}");
    expect(reorg).toContain("await syncForfeitedDepositToEstateAsset(conn, row);\n      onupdated?.();");
    expect(assets).toContain("const key = `${workspaceDb}:${revision}`;");
    expect(assets).toContain("loadedKey === key");
    expect(workbench).toContain('onclick={() => go("announce")}>{caseCopy.openAnnouncement}');
    expect(workbench).toContain('closeout={convertedFromReorg}');
    expect(workbench).toContain("{#each auditItems as item (item.key)}");
  });
});

const forkTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const sessions: Surreal[] = [];
afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map((database) => database.close()));
});

async function workspaceFixture() {
  const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
  const namespace = process.env.LOCAL_SURREAL_NS ?? "main";
  const database = `p2_dossier_${crypto.randomUUID().replaceAll("-", "")}`;
  const root = new Surreal({ websocketImpl: CloseBoundedWebSocket });
  sessions.push(root);
  await root.connect(url, { namespace, database, authentication: {
    username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root", password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
  } });
  for (const script of await loadTemplateScripts({ oidcJwksUrl: "https://issuer.example.test/jwks.json" })) {
    await root.query(script.sql).collect();
  }
  return { conn: createBrowserConn(root), url, namespace, database };
}

forkTest("旧案编辑保留上海日历，明确设置后持久保存", async () => {
  const { conn } = await workspaceFixture();
  await conn.query("CREATE bankruptcy_case:current SET case_name = '旧案';");
  const original = (await loadBankruptcyCase(conn))!;
  await saveBankruptcyCase(conn, { ...original, case_name: "旧案更名" }, { expectedUpdatedAt: original.updated_at });
  const edited = (await loadBankruptcyCase(conn))!;
  expect(edited.paper_zone).toBeUndefined();
  await saveBankruptcyCase(conn, { ...edited, paper_zone: "America/Phoenix" }, { expectedUpdatedAt: edited.updated_at });
  expect((await loadBankruptcyCase(conn))?.paper_zone).toBe("America/Phoenix");
});

forkTest("公司 fork：转清算冻结表决与财产快照，清算后并发和重复同步沿用同一财产", async () => {
  const { conn } = await workspaceFixture();
  const initial = { case_name: "测试重整案", procedure_type: "reorganization" as const, filing_deadline: "2026-06-01",
    supplement_fee_standard: "  每件 2,000 元由补充申报人承担  " };
  await saveBankruptcyCase(conn, initial);
  expect((await loadBankruptcyCase(conn))?.paper_zone).toBe(browserCaseZone());
  await conn.query(`
    CREATE creditor_roster:first SET name = '债权人一', subject_type = 'person', identity_code = 'FIRST',
      reorg_group_summary = '有财产担保债权 12.50；普通债权 0.10';
    CREATE creditor_roster:second SET name = '债权人二', subject_type = 'person', identity_code = 'SECOND', reorg_group_summary = '普通债权 0.20';
    CREATE employee_claim:published SET employee_name = '职工', publicity_status = 'publicized', total_amount = 33.05;
    CREATE employee_claim:draft SET employee_name = '草稿职工', publicity_status = 'draft', total_amount = 1000;
    CREATE roster_meeting:closed SET title = '重整表决', roster_sheet = sheet:fixture, display_field = 'name',
      scheduled_at = d'2026-04-10T00:00:00Z', ended_at = d'2026-04-10T10:00:00Z', admission = 'direct', status = 'closed', created_by = 'fixture',
      voting_settings = { employeeOfflineBallots: { first: { reference: '职代会第一号', approveCount: 3, approveAmount: 33.05,
        nonApproveCount: 0, nonApproveAmount: 0 } } };
    CREATE roster_meeting:started SET title = '职工补充表决', roster_sheet = sheet:fixture, display_field = 'name',
      scheduled_at = d'2026-04-12T00:00:00Z', admission = 'direct', created_by = 'fixture',
      voting_settings = { offline_employee_vote: { document_no: '职代会第二号', approve_count: 2, approve_amount: 20 } };
    CREATE roster_meeting:future SET title = '未来会议', roster_sheet = sheet:fixture, display_field = 'name',
      scheduled_at = d'2090-04-10T00:00:00Z', admission = 'direct', created_by = 'fixture';
  `);
  const investor = { investor_name: "测试投资人", investor_role: "strategic", status: "defaulted",
    committed_amount: 100, paid_amount: 0, deposit_amount: 20.25 } as const;
  await saveReorgInvestor(conn, investor);
  const before = (await loadBankruptcyCase(conn))!;
  expect(before.supplement_fee_standard).toBe("每件 2,000 元由补充申报人承担");
  const ruling = { ruling_number: "转换裁定", ruled_at: "2026-05-01" };
  await convertCaseToLiquidation(conn, before, ruling);
  const after = (await loadBankruptcyCase(conn))!;
  const snapshot = after.procedure_conversions?.[0]?.reorg_snapshot;
  expect(after.procedure_type).toBe("liquidation");
  expect(snapshot).toMatchObject({
    captured_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/u),
    group_summaries: { groups: [{ group: "secured", creditor_count: 1, total_amount: 12.5 }, { group: "ordinary", creditor_count: 2, total_amount: 0.3 }],
      publicized_employee_claim_count: 1, publicized_employee_claim_amount: 33.05 },
    offline_employee_votes: [
      { meeting_title: "重整表决", poll_id: "first", reference: "职代会第一号", approveCount: 3, approveAmount: 33.05 },
      { meeting_title: "职工补充表决", reference: "职代会第二号", approveCount: 2, approveAmount: 20 },
    ],
    meetings_summary: [{ title: "重整表决", status: "closed", ended_at: "2026-04-10T10:00:00.000Z" }, { title: "职工补充表决", status: "open" }],
    investor_deposits: { count: 1, total_amount: 20.25, forfeited_amount: 0, status_counts: { defaulted: 1 },
      entries: [{ investor_name: "测试投资人", deposit_disposition: "held" }] },
  });
  const [held] = (await loadReorgExecution(conn)).investors;
  await expect(syncForfeitedDepositToEstateAsset(conn, held!)).rejects.toThrow("请先登记违约罚没");
  const disposition = { ...investor, deposit_disposition: "forfeited_to_estate", deposit_disposition_amount: 20.25 } as const;
  expect(() => saveReorgInvestor(conn, { ...disposition, deposit_disposition_amount: 20.26 }, held)).toThrow("不得超过实付保证金");
  await saveReorgInvestor(conn, disposition, held);
  const [forfeited] = (await loadReorgExecution(conn)).investors;
  expect(forfeited?.deposit_asset_exists).toBe(false);
  const attempts = await Promise.allSettled([
    syncForfeitedDepositToEstateAsset(conn, forfeited!), syncForfeitedDepositToEstateAsset(conn, forfeited!),
  ]);
  expect(attempts.some(({ status }) => status === "fulfilled")).toBe(true);
  const id = await syncForfeitedDepositToEstateAsset(conn, forfeited!);
  expect(await listEstateAssets(conn)).toMatchObject([{
    id, asset_name: "重整投资人违约罚没保证金（测试投资人）", category: "cash", status: "realized",
    appraisal_value: 20.25, realized_net_value: 20.25, note: "依重整投资协议及终止重整裁定罚没归入破产财产",
  }]);
  const [linked] = (await loadReorgExecution(conn)).investors;
  expect(linked).toMatchObject({ linked_estate_asset_id: id, deposit_asset_exists: true });
  await saveReorgInvestor(conn, { ...disposition, deposit_disposition_amount: 19.11, deposit_disposition_note: "  更正罚没依据  " }, linked);
  const [corrected] = (await loadReorgExecution(conn)).investors;
  expect(await syncForfeitedDepositToEstateAsset(conn, corrected!)).toEqual(id);
  const assets = await listEstateAssets(conn);
  expect(assets).toMatchObject([{ id, appraisal_value: 19.11, realized_net_value: 19.11, note: "更正罚没依据" }]);
  await removeEstateEntry(conn, assets[0]!);
  const [broken] = (await loadReorgExecution(conn)).investors;
  expect(broken).toMatchObject({ linked_estate_asset_id: id, deposit_asset_exists: false });
  const replaced = await syncForfeitedDepositToEstateAsset(conn, broken!);
  expect(replaced).not.toEqual(id);
  expect(await listEstateAssets(conn)).toMatchObject([{ id: replaced, realized_net_value: 19.11 }]);

  await conn.query("UPDATE creditor_roster:first SET reorg_group_summary = '普通债权 999'; UPDATE roster_meeting:closed SET voting_settings = NONE;");
  await convertCaseToLiquidation(conn, before, ruling);
  await saveBankruptcyCase(conn, { ...after, supplement_fee_standard: " " }, { expectedUpdatedAt: after.updated_at });
  const saved = await loadBankruptcyCase(conn);
  expect(saved?.supplement_fee_standard).toBeUndefined();
  expect(saved?.procedure_conversions).toHaveLength(1);
  expect(saved?.procedure_conversions?.[0]?.reorg_snapshot).toEqual(snapshot);
  await expect(conn.query("UPDATE bankruptcy_case:current SET procedure_conversions[0].reorg_snapshot.investor_deposits.count = 2;")).rejects.toThrow("conversion history is append only");
  expect(await listCourtRulings(conn)).toHaveLength(1);
  const dossier = await conn.transaction((tx) => buildCaseDossier(tx));
  expect(dossier.content).toContain("重整程序历史表决与转换快照");
  expect(dossier.content).toContain("职代会第一号");
  expect(dossier.content).toContain("普通债权组 | 2 | ¥0.3000");
  expect(dossier.content).toContain("测试投资人 | 已违约 | ¥20.25 | 暂存待处理");
  expect(dossier.content).toContain("更正罚没依据");
  expect(dossier.audit.find(({ key }) => key === "investor_deposits")?.status).toBe("pass");
}, 30_000);

forkTest("公司 fork：从当前名册和签发、转让台账追溯，按最新已发布公告核对截止日", async () => {
  const { conn, url, namespace, database } = await workspaceFixture();
  const key = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  await conn.query(`
    DEFINE ACCESS OVERWRITE admin ON DATABASE TYPE JWT ALGORITHM HS256 KEY '${key}';
    CREATE user:author SET subject = 'author', email = 'author@example.test', display_name = '经办', kind = 'human', is_admin = true;
    CREATE user:reviewer SET subject = 'reviewer', email = 'reviewer@example.test', display_name = '复核', kind = 'human', is_admin = true;
    CREATE creditor_roster:claim SET name = '原债权人', subject_type = 'person', identity_code = 'ORIGINAL';
    CREATE claim_submission:receipt9001 SET roster_id = creditor_roster:claim, identity_code = 'ORIGINAL',
      status = 'submitted', portal_stage = 'under_review', is_late_supplement = true;
    CREATE creditor_announcement:acceptance SET title = '受理公告', category = 'acceptance', case_name = '案件', debtor_name = '债务人',
      body_markdown = '正文', status = 'published', filing_deadline = '2026-12-10', published_at = d'2026-11-01T00:00:00Z';
    CREATE creditor_announcement:correction SET title = '更正公告', category = 'correction', case_name = '案件', debtor_name = '债务人',
      body_markdown = '正文', status = 'published', filing_deadline = '2026-12-03', published_at = d'2026-11-11T00:00:00Z';
    CREATE creditor_announcement:meeting SET title = '会议公告', category = 'meeting', case_name = '案件', debtor_name = '债务人',
      body_markdown = '正文', status = 'published', filing_deadline = '2026-12-22', published_at = d'2026-11-22T00:00:00Z';
    CREATE creditor_announcement:draft SET title = '更正草稿', category = 'correction', case_name = '案件', debtor_name = '债务人',
      body_markdown = '正文', filing_deadline = '2026-12-30';
  `);
  await saveBankruptcyCase(conn, { case_name: "案件", paper_zone: "Asia/Shanghai", procedure_type: "liquidation", filing_deadline: "2026-12-10", require_partner_approval: true });
  expect(await loadLatestPublishedFilingAnnouncement(conn)).toMatchObject({ filing_deadline: "2026-12-03" });
  expect((await loadBankruptcyCase(conn))?.filing_deadline).toBe("2026-12-10");

  async function admin(sub: "author" | "reviewer") {
    const client = new Surreal({ websocketImpl: CloseBoundedWebSocket });
    sessions.push(client);
    await client.connect(url, { namespace, database });
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const jwt = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ ns: namespace, db: database, ac: "admin", RL: ["Owner"], sub,
      exp: Math.floor(Date.now() / 1000) + 120 })}`;
    await client.authenticate(`${jwt}.${createHmac("sha256", key).update(jwt).digest("base64url")}`);
    return createBrowserConn(client);
  }
  const author = await admin("author");
  const reviewer = await admin("reviewer");
  const original = (await loadBankruptcyCase(author))!;
  const edit = { ...original, paper_zone: "America/Phoenix" };
  const expectedUpdatedAt = original.updated_at;
  await expect(saveBankruptcyCase(author, edit, { expectedUpdatedAt })).rejects.toThrow("确认公告");
  await expect(author.query("UPDATE bankruptcy_case:current SET paper_zone = 'America/Phoenix';")).rejects.toThrow();
  const confirmed = calendarConfirmation(original.paper_zone, edit.paper_zone, await publishedCalendarDates(author));
  expect(confirmed?.notices).toHaveLength(3);
  await expect(saveBankruptcyCase(author, edit, { expectedUpdatedAt, confirmed: { ...confirmed!, notices: [] } })).rejects.toThrow("确认公告");
  await saveBankruptcyCase(author, edit, { expectedUpdatedAt, confirmed });
  expect((await loadBankruptcyCase(reviewer))?.paper_zone).toBe("America/Phoenix");
  expect(await reviewer.query("SELECT <string>actor AS who, previous, notices FROM case_calendar_log WHERE zone = 'America/Phoenix';"))
    .toEqual([{ who: "user:author", previous: "Asia/Shanghai", notices: confirmed!.notices }]);
  await author.query(`CREATE claim_decision_draft:fixture SET submission_id = claim_submission:receipt9001, version = 1,
    submission_updated_at = claim_submission:receipt9001.updated_at, confirmed_principal = 10, confirmed_interest = 0.1,
    confirmed_penalty = 0.2, unconfirmed_amount = 1.1, reason = '复核拟稿', drafted_by = <string>fn::current_user();`);
  const pending = await reviewer.transaction((tx) => buildCaseDossier(tx));
  expect(pending.content).toContain("第 1 版待审批");
  expect(pending.audit[0]).toMatchObject({ status: "warn", summary: expect.stringContaining("待审批拟稿 1 笔") });

  await reviewer.query(`UPDATE claim_decision_draft:fixture SET status = 'approved', reviewed_by = <string>fn::current_user(), reviewed_at = time::now();
    CREATE claim_transfer_record SET roster_id = creditor_roster:claim, submission_id = claim_submission:receipt9001,
      original_creditor_name = '原债权人', transferee_name = '当前受让人', transferee_identity_code = 'TRANSFEREE',
      transfer_amount = 10.3, notice_date = '2026-12-01';
    UPDATE claim_submission:receipt9001 SET supplement_fee_status = 'waived';`);
  await saveCourtRuling(reviewer, { ruling_type: "closure", ruling_number: "终结裁定", ruled_at: "2026-12-03" });
  const result = await reviewer.transaction((tx) => buildCaseDossier(tx));
  expect(result.content).toContain("| CLM-〔尾号 9001〕 | 当前受让人 | 原债权人 → 当前受让人（通知 2026-12-01） | 1 | 已四眼复核 | ¥10.30 | ¥1.10 | 免收 |");
  expect(result.audit.every(({ status }) => status === "pass")).toBe(true);
}, 30_000);
