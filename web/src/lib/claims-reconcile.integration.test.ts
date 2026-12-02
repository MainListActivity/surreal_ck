// 本地公司 fork 集成测试：对真实 workspace 模板跑对账的实际 SQL——
// loadReconciliation 并行读取（含 ORDER BY 投影约束）、finding UPSERT、
// supplement 追加与排序、ALLINSIDE 四类枚举断言。
//   "$HOME/.surrealdb/surreal" start --user root --pass root memory --bind 127.0.0.1:8000
//   SURREAL_BINARY="$HOME/.surrealdb/surreal" RUN_LOCAL_SURREALDB_TESTS=1 bun test src/lib/claims-reconcile.integration.test.ts
import { afterEach, describe, expect, test } from "bun:test";
import { StringRecordId, Surreal } from "surrealdb";
import { calculateAdministratorRemuneration, calculateClaimsDistribution } from "@surreal-ck/shared/claims-distribution";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import {
  buildClaimCorrespondenceCsv,
  advanceClaimProgressBatch,
  buildUndisputedClaimsCsv,
  canConfirmClaim,
  loadReconciliation,
  openClaimObjectionTargets,
  publishClaimDecision,
  registerClaimsConfirmation,
  reviewClaimObjection,
  saveFinding,
  sendSupplementRequest,
} from "./claims-reconcile";
import { convertCaseToLiquidation, listCourtRulings, listEmployeeClaims, loadBankruptcyCase, saveBankruptcyCase, saveCourtRuling, saveEmployeeClaim } from "./bankruptcy-case";
import { caseWorkflowSteps, loadCaseWorkflowDetails } from "./case-workflow";
import { buildDistributionClaimsFromReconRows } from "./claims-multidim-sync";
import {
  buildBankPayoutCsv, buildEscrowRegisterCsv, employeeDistributionClaims, listDistributionBatches,
  listDistributionBatchItems, loadDistributionSources, saveDistributionBatch, saveDistributionReceipt,
} from "./distribution-execution";
import { estateCollateralInputs, estateExpenseTotal, listEstateAssets, saveEstateAsset, saveEstateExpense } from "./estate-ledger";
import { createBrowserConn, type SurrealConn } from "./surreal";

const localSurrealTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const opened: Surreal[] = [];

afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((db) => db.close()));
});

async function setupWorkspace(): Promise<{ conn: SurrealConn }> {
  const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
  const namespace = process.env.LOCAL_SURREAL_NS ?? "main";
  const database = `claims_recon_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  const authentication = {
    username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
    password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
  };

  const inspector = new Surreal();
  opened.push(inspector);
  await inspector.connect(url, { authentication, namespace, database });

  const scripts = await loadTemplateScripts({ oidcJwksUrl: "https://issuer.example.test/jwks.json" });
  for (const script of scripts) {
    await inspector.query(script.sql);
  }
  const conn = createBrowserConn(inspector);
  return { conn };
}

describe("债权对账 · 真实 fork 模板集成", () => {
  localSurrealTest("管理人可以从对账读取分笔申报和下载所需的附件元数据", async () => {
    const { conn } = await setupWorkspace();
    await conn.query(`
      CREATE creditor_roster:multi SET subject_type = "enterprise", name = "多笔申报债权人", identity_code = "MULTI";
      CREATE creditor_roster:legacy SET subject_type = "person", name = "旧申报债权人", identity_code = "LEGACY";
      CREATE claim_submission:multi SET roster_id = creditor_roster:multi, identity_code = "MULTI", status = "submitted",
        principal = 400, fixed_interest = 50, penalty = 10, claim_items = [
          { title: "购销合同", nature: "ordinary", principal: 100, fixed_interest: 0 },
          { title: "工程款", nature: "construction_priority", principal: 300, fixed_interest: 50, penalty: 10,
            priority_claim: "建设工程价款优先权", note: "截至受理日" }
        ];
      CREATE claim_submission:legacy SET roster_id = creditor_roster:legacy, identity_code = "LEGACY", status = "submitted", principal = 1;
      CREATE claim_attachment:contract SET submission_id = claim_submission:multi, attachment_type = "contract",
        file_name = "C3.docx", content_type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        byte_size = 1024, storage_key = "fixture/contract", uploaded_at = d"2026-10-01T12:00:00Z";
      CREATE claim_attachment:statement SET submission_id = claim_submission:multi, attachment_type = "statement",
        file_name = "C4.xlsx", content_type = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        byte_size = 2048, storage_key = "fixture/statement", uploaded_at = d"2026-10-01T12:00:01Z";
      CREATE claim_attachment:other SET submission_id = claim_submission:multi, attachment_type = "other",
        file_name = "C5.csv", content_type = "text/csv", byte_size = 10, storage_key = "fixture/other",
        uploaded_at = d"2026-10-01T12:00:02Z";
    `);
    const { rows } = await loadReconciliation(conn);
    expect(rows.find((row) => row.identity_code === "LEGACY")).toMatchObject({
      declared_principal: 1, declared_fixed_interest: null, claim_items: [], attachments: [],
    });
    const multi = rows.find((row) => row.identity_code === "MULTI");
    expect(multi).toMatchObject({
      declared_principal: 400, declared_fixed_interest: 50, declared_penalty: 10,
      claim_items: [
        { title: "购销合同", nature: "ordinary", principal: 100, fixed_interest: 0, penalty: null, priority_claim: null, note: null },
        { title: "工程款", nature: "construction_priority", principal: 300, fixed_interest: 50, penalty: 10,
          priority_claim: "建设工程价款优先权", note: "截至受理日" },
      ],
      attachments: [
        { id: "claim_attachment:contract", attachment_type: "contract", file_name: "C3.docx", byte_size: 1024 },
        { id: "claim_attachment:statement", attachment_type: "statement", file_name: "C4.xlsx", byte_size: 2048 },
        { id: "claim_attachment:other", attachment_type: "other", file_name: "C5.csv", content_type: "text/csv",
          byte_size: 10, uploaded_at: "2026-10-01T12:00:02.000Z" },
      ],
    });
    expect(JSON.stringify(multi?.attachments)).not.toContain("storage_key");
  });

  localSurrealTest("往来 CSV 可按本人或全案导出补正、回复及结论版本，并保护公式单元格", async () => {
    const { conn } = await setupWorkspace();
    await conn.query(`
      CREATE creditor_roster:own SET subject_type = "enterprise", name = "甲公司", identity_code = "OWN";
      CREATE creditor_roster:other SET subject_type = "enterprise", name = "乙公司", identity_code = "OTHER";
      CREATE claim_submission:own SET roster_id = creditor_roster:own, identity_code = "OWN", status = "submitted",
        manager_note = "不要导出内部笔记";
      CREATE claim_submission:other SET roster_id = creditor_roster:other, identity_code = "OTHER", status = "submitted";
      CREATE claim_supplement:request SET submission_id = claim_submission:own, direction = "manager_request",
        actor = "管理人", body = "=请补充合同", created_at = time::now();
      CREATE claim_attachment:reply SET submission_id = claim_submission:own, attachment_type = "contract",
        file_name = "回复.pdf", content_type = "application/pdf", byte_size = 12, storage_key = "fixture/reply",
        uploaded_at = time::now();
      CREATE claim_supplement:reply SET submission_id = claim_submission:own, direction = "creditor_reply",
        actor = "甲公司", body = "已回复", request_id = claim_supplement:request,
        attachment_ids = [claim_attachment:reply], created_at = time::now();
      CREATE claim_supplement:other SET submission_id = claim_submission:other, direction = "manager_request",
        actor = "管理人", body = "乙公司专用", created_at = time::now();
      UPDATE claim_submission:own SET portal_stage = "under_review", portal_stage_by = "管理人";
      CREATE claim_decision SET submission_id = claim_submission:own, version = 1, reason = "材料已确认",
        confirmed_principal = 100, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 20;
    `);
    const single = await buildClaimCorrespondenceCsv(conn, "claim_submission:own");
    expect(single).toContain("甲公司");
    expect(single).toContain("'=请补充合同");
    expect(single).toContain("已回复");
    expect(single).toContain("回复.pdf");
    expect(single).toContain("审查结论");
    expect(single).toContain("材料已确认");
    expect(single).not.toContain("不要导出内部笔记");
    expect(single).not.toContain("乙公司");
    expect(await buildClaimCorrespondenceCsv(conn)).toContain("乙公司专用");

    // 验证 loadReconciliation 能拉取最高 version 的最新 claim_decision
    await conn.query(`
      CREATE claim_decision SET submission_id = claim_submission:own, version = 2, reason = "复核调整确认",
        confirmed_principal = 120, confirmed_interest = 10, confirmed_penalty = 0, unconfirmed_amount = 0;
    `);
    const recon = await loadReconciliation(conn);
    const ownRow = recon.rows.find((row) => row.identity_code === "OWN");
    expect(ownRow?.latest_decision).toMatchObject({
      version: 2,
      confirmed_principal: 120,
      confirmed_interest: 10,
      confirmed_penalty: 0,
      unconfirmed_amount: 0,
      reason: "复核调整确认",
    });
    expect(ownRow?.latest_decision?.published_at).toBeTruthy();
  });

  localSurrealTest("v1 已提交申报可受理并补正，状态与时间线在同一事务更新", async () => {
    const { conn } = await setupWorkspace();
    await conn.query(`
      CREATE creditor_roster:progress SET subject_type = "enterprise", name = "样本债权人", identity_code = "PROGRESS-001";
      CREATE claim_submission:progress SET roster_id = creditor_roster:progress,
        identity_code = "PROGRESS-001", principal = 500, status = "submitted",
        submitted_at = d"2025-01-01T00:00:00Z";
    `);
    await sendSupplementRequest(conn, {
      submission_id: "claim_submission:progress",
      body: "请补充对账单",
      actor: "样本管理人",
      dueAt: "2027-01-10T12:00:00Z",
    });
    const stages = await conn.query<{ stage: string }>(
      "SELECT stage, created_at FROM claim_progress_event ORDER BY created_at ASC, id ASC;",
    );
    expect(stages.map((entry) => entry.stage)).toEqual(["accepted", "needs_info"]);
    const [request] = await conn.query<{ due_at: unknown }>("SELECT due_at FROM claim_supplement;");
    expect(String(request?.due_at)).toContain("2027-01-10");
    const [submission] = await conn.query<{ portal_stage: string; status: string }>(
      "SELECT portal_stage, status FROM claim_submission:progress;",
    );
    expect(submission).toEqual({ portal_stage: "needs_info", status: "submitted" });
  });

  localSurrealTest("055 表建好：装配四列、finding UPSERT 往返、supplement 追加排序", async () => {
    const { conn } = await setupWorkspace();

    await conn.query(`
      CREATE creditor_roster:r1 SET subject_type = "enterprise", name = "集成测试债权人", identity_code = "INT-RECON-001";
      CREATE enterprise_ledger:l1 SET identity_code = "INT-RECON-001", principal = 100000, book_interest = 7024.66;
      CREATE claim_submission:s1 SET
        roster_id = creditor_roster:r1,
        identity_code = "INT-RECON-001",
        principal = 110000,
        rate_segments = [
          { start: "2024-01-01", end: "2024-07-01", annual_rate: 0.06 },
          { start: "2024-07-01", end: "2025-01-01", annual_rate: 0.08 }
        ],
        interest_start = d"2024-01-01T00:00:00Z",
        interest_end = d"2025-01-01T00:00:00Z",
        interest_method = "simple",
        penalty = NONE,
        status = "submitted";
      CREATE interest_calculation:c1 SET
        submission_id = claim_submission:s1,
        rule_version = "interest-rules/v1",
        inputs = {},
        segments = [{ index: 0, start: "2024-01-01", end: "2025-01-01", days: 366, base: 100000, annual_rate: 0.07, interest: 7024.66 }],
        days_total = 366,
        total_interest = 7024.66,
        penalty_amount = 0,
        total_amount = 7024.66,
        calculated_at = d"2025-01-15T00:00:00Z";
    `);

    // 真实 schema 下七路读取：本金差一行（申报 110000 ≠ 账面 100000）。
    const first = await loadReconciliation(conn);
    expect(first.rows).toHaveLength(1);
    const row = first.rows[0]!;
    expect(row.categories).toEqual(["amount_mismatch", "missing_evidence"]);
    expect(row.calculation?.total_interest).toBe(7024.66);
    expect(row.book_principal).toBe(100000);

    // finding UPSERT：同 identity_code 覆盖 note/state，行数仍 1。
    await saveFinding(conn, {
      identity_code: "INT-RECON-001",
      categories: ["amount_mismatch"],
      manager_note: "初核：本金差一万元",
      state: "open",
      linked_submission_id: "claim_submission:s1",
      updated_by: "集成管理人",
    });
    await saveFinding(conn, {
      identity_code: "INT-RECON-001",
      categories: ["amount_mismatch", "missing_evidence"],
      manager_note: "已发补充要求",
      state: "waiting_creditor",
      linked_submission_id: "claim_submission:s1",
      updated_by: "集成管理人",
    });
    const second = await loadReconciliation(conn);
    expect(second.findings).toHaveLength(1);
    expect(second.findings[0]!.state).toBe("waiting_creditor");
    expect(second.findings[0]!.manager_note).toBe("已发补充要求");

    // supplement 追加 + ORDER BY created_at ASC 投影在真实解析器下可执行。
    await sendSupplementRequest(conn, {
      submission_id: "claim_submission:s1",
      body: "请补充银行流水",
      actor: "集成管理人",
    });
    const third = await loadReconciliation(conn);
    expect(third.supplements).toHaveLength(1);
    expect(third.supplements[0]!.direction).toBe("manager_request");
    expect(third.supplements[0]!.actor).toBe("集成管理人");
  });

  localSurrealTest("四类枚举断言：第五类 category 被 ALLINSIDE 拒绝", async () => {
    const { conn } = await setupWorkspace();
    await expect(
      saveFinding(conn, {
        identity_code: "BAD-1",
        categories: ["not_a_category" as never],
        manager_note: null,
        state: "open",
        updated_by: "x",
      }),
    ).rejects.toThrow();
  });
});

localSurrealTest("业务直连保存主档、程序转换、职工公示与一般法院裁定", async () => {
  const { conn } = await setupWorkspace();
  const data = {
    case_name: "测试主档", procedure_type: "pre_reorganization" as const, case_number: "测试破产案",
    court_name: "测试法院", acceptance_date: "2026-02-01", filing_deadline: "2026-04-01",
  };
  await expect(saveBankruptcyCase(conn, { ...data, acceptance_date: "2026-02-30" })).rejects.toThrow("裁定受理日");
  await saveBankruptcyCase(conn, data);
  const initial = await loadBankruptcyCase(conn);
  expect(initial).toMatchObject(data);
  await saveBankruptcyCase(conn, { ...data, procedure_type: "reorganization", reorg_plan_deadline: "2026-07-01" }, {
    expectedUpdatedAt: initial?.updated_at, convertedAt: "2026-04-15", conversionRulingNo: "程序转换裁定",
  });
  expect(await loadBankruptcyCase(conn)).toMatchObject({
    procedure_type: "reorganization",
    procedure_conversions: [{
      from: "pre_reorganization", to: "reorganization", converted_at: "2026-04-15", ruling_number: "程序转换裁定",
    }],
  });
  await expect(saveBankruptcyCase(conn, data, { expectedUpdatedAt: initial?.updated_at })).rejects.toThrow("主档已更新");
  await expect(conn.query('CREATE bankruptcy_case:duplicate SET case_name = "重复主档";')).rejects.toThrow("use bankruptcy_case:current");
  await saveEmployeeClaim(conn, { employee_name: "职工测试", wage_amount: 70.25, compensation_amount: 10, publicity_status: "draft" });
  const [employee] = await listEmployeeClaims(conn);
  expect(employee).toMatchObject({ total_amount: 80.25, publicity_status: "draft" });
  await saveEmployeeClaim(conn, {
    employee_name: "职工测试", wage_amount: 70.25, compensation_amount: 10, publicity_status: "publicized",
  }, String(employee!.id));
  expect(await listEmployeeClaims(conn)).toMatchObject([{ publicity_status: "publicized" }]);
  await saveCourtRuling(conn, { ruling_type: "reorg_approval", ruling_number: "重整裁定", ruled_at: "2026-04-18" });
  expect(await listCourtRulings(conn)).toMatchObject([{ ruling_type: "reorg_approval", ruled_at: "2026-04-18" }]);
}, 30_000);

localSurrealTest("081：终止重整与主档切换原子提交，重试保留全部案件档案", async () => {
  const { conn } = await setupWorkspace();
  await saveBankruptcyCase(conn, {
    case_name: "转换集成破产重整案件", procedure_type: "reorganization", case_number: "转换集成案号",
    acceptance_date: "2026-01-01", reorg_plan_deadline: "2026-07-01",
  });
  await saveEmployeeClaim(conn, {
    employee_name: "测试职工", wage_amount: 15, compensation_amount: 0, publicity_status: "publicized",
  });
  await saveEstateAsset(conn, {
    asset_name: "测试设备", category: "equipment", status: "auctioning", appraisal_value: 100, realized_net_value: 0,
  });
  await conn.query(`
    CREATE creditor_roster:conversion SET name = "测试债权人", subject_type = "person", identity_code = "fixture-conversion";
    CREATE claim_submission:conversion SET roster_id = creditor_roster:conversion, identity_code = "fixture-conversion",
      status = "submitted", principal = 30;
    CREATE roster_meeting:archived SET title = "历史重整会议", roster_sheet = sheet:fixture, display_field = "name",
      scheduled_at = d"2026-04-10T00:00:00Z", admission = "direct", status = "closed", created_by = "测试主持人";
  `);
  const progress = {
    rosterSize: 1, externalSubmitted: 1, needsInfo: 0, publishedAnnouncements: 0, latestFilingDeadline: null,
    pendingDecision: 1, publishedDecisions: 0, rosterMeetingCount: 1, openRosterMeetingCount: 0, latestOpenMeeting: null,
  };
  const before = await loadCaseWorkflowDetails(conn);
  expect(before).toMatchObject({ employees: 1, publicized: 1, assets: 1, resolvedAssets: 0 });
  expect(caseWorkflowSteps(progress, before).at(-1)?.key).toBe("outcome");
  const ruling = { ruling_number: "转换集成裁定", ruled_at: "2026-04-15" };
  await expect(convertCaseToLiquidation(conn, before.caseRecord!, { ...ruling, ruled_at: "2025-12-31" })).rejects.toThrow("裁定日期");
  expect(await listCourtRulings(conn)).toHaveLength(0);

  await convertCaseToLiquidation(conn, before.caseRecord!, ruling);
  await convertCaseToLiquidation(conn, before.caseRecord!, ruling);
  const after = await loadCaseWorkflowDetails(conn);
  expect(after).toMatchObject({
    assets: 1, publicized: 1,
    caseRecord: {
      case_name: "转换集成破产清算案件", procedure_type: "liquidation", acceptance_date: "2026-01-01", bankruptcy_declared_at: "2026-04-15",
      procedure_conversions: [{ from: "reorganization", to: "liquidation", converted_at: "2026-04-15", ruling_number: ruling.ruling_number }],
    },
  });
  expect(await listCourtRulings(conn)).toMatchObject([{ ruling_type: "reorg_to_liquidation", ...ruling }]);
  expect(caseWorkflowSteps(progress, after).at(-1)?.key).toBe("payout");
  expect((await loadReconciliation(conn)).rows).toMatchObject([{ submission_id: "claim_submission:conversion" }]);
  expect(await listEstateAssets(conn)).toMatchObject([{ asset_name: "测试设备" }]);
  expect(await conn.query("SELECT title, status FROM roster_meeting:archived;"))
    .toMatchObject([{ title: "历史重整会议", status: "closed" }]);
}, 30_000);

localSurrealTest("081：真实台账测算、法院裁定批次、118/119 提存以及回单不可重复登记", async () => {
  const { conn } = await setupWorkspace();
  await saveBankruptcyCase(conn, { case_name: "分配集成案件", procedure_type: "liquidation" });
  await conn.query(`
    CREATE creditor_roster:bank SET name = "测试收款人", subject_type = "person", identity_code = "fixture-bank";
    CREATE creditor_roster:litigation SET name = "测试争议债权人", subject_type = "person", identity_code = "fixture-dispute";
    CREATE claim_submission:bank SET roster_id = creditor_roster:bank, identity_code = "fixture-bank", status = "submitted",
      portal_stage = "under_review", principal = 100, claim_items = [{ title: "抵押权", nature: "secured", principal: 100, collateral_tag: "资产甲" }];
    CREATE claim_submission:litigation SET roster_id = creditor_roster:litigation, identity_code = "fixture-dispute",
      status = "submitted", portal_stage = "under_review", principal = 80;
    CREATE creditor_payout_account SET roster_id = creditor_roster:bank,
      account_name = "测试收款人", bank_name = "测试银行", account_number = $account, bank_code = $bank_code;
    CREATE creditor_payout_account SET roster_id = creditor_roster:litigation,
      account_name = "测试争议债权人", bank_name = "测试银行", account_number = $account;
  `, { account: "0".repeat(8) + "5013", bank_code: "0".repeat(12) });
  for (const [submission_id, amount] of [["claim_submission:bank", 100], ["claim_submission:litigation", 80]] as const) {
    await publishClaimDecision(conn, submission_id, {
      confirmedPrincipal: amount, confirmedInterest: 0, confirmedPenalty: 0,
      unconfirmedAmount: 0, reason: "确认测试金额",
    });
  }
  await conn.query(`
    CREATE claim_objection:distribution SET target_submission_id = claim_submission:litigation, objector_roster_id = creditor_roster:litigation,
      objector_name = "测试争议债权人", kind = "self", grounds = "债权金额待确权";
    UPDATE claim_objection:distribution SET status = "litigation_pending", lawsuit_case_no = "测试诉讼案号", replied_at = time::now();
  `);
  await saveEmployeeClaim(conn, { employee_name: "公示职工", wage_amount: 15, compensation_amount: 5, publicity_status: "publicized" });
  await saveEmployeeClaim(conn, { employee_name: "草稿职工", wage_amount: 900, compensation_amount: 0, publicity_status: "draft" });
  await saveEstateAsset(conn, {
    asset_name: "已变价设备", collateral_tag: "资产甲", category: "equipment", status: "realized", appraisal_value: 140, realized_net_value: 130,
  });
  await saveEstateAsset(conn, { asset_name: "现金", category: "cash", status: "realized", appraisal_value: 50, realized_net_value: 50 });
  const { totals: feeBase } = calculateClaimsDistribution({
    claims: buildDistributionClaimsFromReconRows((await loadDistributionSources(conn)).reconRows),
    assets: estateCollateralInputs(await listEstateAssets(conn)),
    bankruptcyCosts: 0,
  });
  const remuneration = calculateAdministratorRemuneration(feeBase.generalPoolForCreditors, {
    securedRealizationValue: feeBase.securedPoolUsed,
  });
  expect(remuneration).toMatchObject({ maximum: 9.6, securedMaximum: 1.2 });
  await saveEstateExpense(conn, { title: "管理人报酬", kind: "administrator_fee", amount: remuneration.maximum, paid: true });
  await saveEstateExpense(conn, { title: "破产费用", kind: "bankruptcy_cost", amount: 0.4, paid: false });
  const sources = await loadDistributionSources(conn);
  const result = calculateClaimsDistribution({
    claims: [...buildDistributionClaimsFromReconRows(sources.reconRows), ...employeeDistributionClaims(sources.employees, new Map())],
    assets: estateCollateralInputs(sources.assets),
    bankruptcyCosts: estateExpenseTotal(sources.expenses),
    payoutRosterIds: sources.payoutRosterIds,
  });
  expect(result.totals).toMatchObject({ securedCollateralSurplus: 30, generalPoolForCreditors: 70, totalAllocated: 170 });
  await expect(saveDistributionBatch(conn, "测试执行", "court_ruling:missing", result)).rejects.toThrow();
  expect(await listDistributionBatches(conn)).toHaveLength(0);
  await saveCourtRuling(conn, { ruling_type: "distribution_approval", ruling_number: "分配集成裁定", ruled_at: "2026-06-01" });
  const [approval] = await listCourtRulings(conn);
  const batch = await saveDistributionBatch(conn, "测试执行", String(approval!.id), result);
  await expect(saveDistributionBatch(conn, "重复批次", String(approval!.id), result)).rejects.toThrow();
  expect(await listDistributionBatches(conn)).toMatchObject([{ batch_name: batch, line_count: 3 }]);
  const rows = await listDistributionBatchItems(conn, batch);
  expect(rows.map(({ disposition, allocated_amount }) => [disposition, allocated_amount])).toEqual([
    ["payable", 100], ["escrow_unclaimed", 20], ["escrow_litigation", 50],
  ]);
  const bank = await buildBankPayoutCsv(conn, batch);
  expect(bank.content.split("\r\n")).toHaveLength(3);
  expect(bank.content).toContain("测试收款人,测试银行,");
  expect(bank.content).not.toContain("测试争议债权人");
  const escrow = buildEscrowRegisterCsv(rows);
  expect(escrow.content).toContain("第118条");
  expect(escrow.content).toContain("第119条");
  expect(escrow.content).not.toContain("fixture-dispute");
  await saveDistributionReceipt(conn, rows[0]!, "测试划付回单");
  await expect(saveDistributionReceipt(conn, rows[0]!, "过时状态")).rejects.toThrow("执行记录已更新");
  await expect(buildBankPayoutCsv(conn, batch)).rejects.toThrow("没有待划付");
  await saveDistributionReceipt(conn, rows[2]!, "测试提存回单");
  const [, , proposedRelease] = await listDistributionBatchItems(conn, batch);
  await expect(saveDistributionReceipt(conn, proposedRelease!, "未决不可划付")).rejects.toThrow();
  await conn.query(`UPDATE claim_objection:distribution SET status = "withdrawn", replied_at = time::now();`);
  await saveDistributionReceipt(conn, proposedRelease!, "测试解除提存回单");
  expect((await listDistributionBatchItems(conn, batch))[2]).toMatchObject({
    payout_status: "released", receipt_no: "测试解除提存回单", escrow_receipt_no: "测试提存回单",
  });
}, 30_000);


localSurrealTest("对账批量受理、复核调增和确权批次均在真实事务中执行", async () => {
  const { conn } = await setupWorkspace();
  await conn.query(`
    CREATE creditor_roster:first SET subject_type = "person", name = "测试债权人甲", identity_code = "fixture-batch-a";
    CREATE creditor_roster:second SET subject_type = "person", name = "测试债权人乙", identity_code = "fixture-batch-b";
    CREATE claim_submission:first SET roster_id = creditor_roster:first, identity_code = "fixture-batch-a", status = "submitted", principal = 110;
    CREATE claim_submission:second SET roster_id = creditor_roster:second, identity_code = "fixture-batch-b", status = "submitted", principal = 660;
  `);
  const ids = ["claim_submission:first", "claim_submission:second"];
  const stages = async () => (await conn.query<{ stage: string }>(
    "SELECT id, portal_stage ?? status AS stage FROM claim_submission ORDER BY id;",
  )).map(({ stage }) => stage);
  await expect(advanceClaimProgressBatch(conn, { submissionIds: [ids[0]!, "claim_submission:missing"], stage: "accepted", actor: "管理人" }))
    .rejects.toThrow("整批未推进");
  expect(await stages()).toEqual(["submitted", "submitted"]);
  await advanceClaimProgressBatch(conn, { submissionIds: ids, stage: "accepted", actor: "管理人" });
  expect(await stages()).toEqual(["accepted", "accepted"]);
  await advanceClaimProgressBatch(conn, { submissionIds: ids, stage: "under_review", actor: "管理人" });
  await expect(conn.query('UPDATE claim_submission:second SET portal_stage = "litigation_pending", portal_stage_by = "管理人";'))
    .rejects.toThrow("invalid portal stage transition");

  const draft = {
    confirmedPrincipal: 100, confirmedInterest: 0, confirmedPenalty: 0, unconfirmedAmount: 10, reason: "初审结论",
  };
  for (const id of ids) await publishClaimDecision(conn, id, draft);
  const stale = (await loadReconciliation(conn)).rows;
  await conn.query(`
    CREATE claim_objection SET target_submission_id = claim_submission:first, objector_roster_id = creditor_roster:first,
      objector_name = "测试债权人甲", kind = "self", grounds = "请复核";
  `);
  const open = await loadReconciliation(conn);
  expect(openClaimObjectionTargets(open.objections)).toEqual(new Set([ids[0]]));
  const objection = open.objections[0]!;
  await reviewClaimObjection(conn, objection, { status: "upheld", reply: "复核维持原结论" });
  const upheld = (await loadReconciliation(conn)).objections[0]!;
  await reviewClaimObjection(conn, upheld, { status: "litigation_pending", reply: "", lawsuitCaseNo: "确权案件测试" });
  const litigating = await loadReconciliation(conn);
  expect(litigating.rows.map((row) => row.portal_stage)).toEqual(["litigation_pending", "decision_published"]);
  expect(litigating.objections[0]).toMatchObject({ status: "litigation_pending", lawsuit_case_no: "确权案件测试" });
  await expect(reviewClaimObjection(conn, objection, { status: "adjusted", reply: "已调整", decision: draft }))
    .rejects.toThrow("异议已更新");
  expect((await loadReconciliation(conn)).rows[0]?.latest_decision?.version).toBe(1);
  await reviewClaimObjection(conn, litigating.objections[0]!, {
    status: "adjusted", reply: "按法院生效裁判调增", decision: { ...draft, confirmedPrincipal: 110, unconfirmedAmount: 0 },
  });
  const current = await loadReconciliation(conn);
  expect(current.rows[0]?.latest_decision).toMatchObject({ version: 2, confirmed_principal: 110 });
  expect(current.objections[0]).toMatchObject({ status: "adjusted", manager_reply: "按法院生效裁判调增", lawsuit_case_no: "确权案件测试" });
  const targets = openClaimObjectionTargets(current.objections);
  expect(current.rows.every((row) => canConfirmClaim(row, targets))).toBe(true);
  const ruling = { ruling_number: "无异议债权确认裁定测试", ruled_at: "2026-05-01" };
  await expect(registerClaimsConfirmation(conn, ruling, stale)).rejects.toThrow("结论已有新版本");
  const csv = buildUndisputedClaimsCsv(current.rows);
  expect(csv.includes("fixture-batch-a")).toBe(false);
  expect(csv).toContain("CLM-first");
  expect(csv).toContain("110.00");
  await registerClaimsConfirmation(conn, ruling, current.rows);
  expect(await stages()).toEqual(["final", "final"]);
  const [registered] = await listCourtRulings(conn);
  expect(registered?.submission_ids).toEqual(ids);
  await expect(conn.query('UPDATE $id SET submission_ids = [];', { id: new StringRecordId(String(registered?.id)) }))
    .rejects.toThrow("confirmed batch is immutable");
  await expect(publishClaimDecision(conn, ids[0]!, draft)).rejects.toThrow("not under review");
}, 30_000);
