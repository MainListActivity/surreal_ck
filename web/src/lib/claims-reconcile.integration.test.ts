import { localTimestamp } from "./local-time";
// 本地公司 fork 集成测试：对真实 workspace 模板跑对账的实际 SQL——
// loadReconciliation 并行读取（含 ORDER BY 投影约束）、finding UPSERT、
// supplement 追加与排序、ALLINSIDE 四类枚举断言。
//   "$HOME/.surrealdb/surreal" start --user root --pass root memory --bind 127.0.0.1:8000
//   SURREAL_BINARY="$HOME/.surrealdb/surreal" RUN_LOCAL_SURREALDB_TESTS=1 bun test src/lib/claims-reconcile.integration.test.ts
import { afterEach, describe, expect, test } from "bun:test";
import { StringRecordId, Surreal } from "surrealdb";
import { CloseBoundedWebSocket } from "../../test-utils/close-bounded-websocket";

import { calculateAdministratorRemuneration, calculateClaimsDistribution } from "@surreal-ck/shared/claims-distribution";
import { evaluateBankruptcyDeadlines, loadBankruptcyDeadlineFacts } from "@surreal-ck/shared/bankruptcy-deadlines";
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
import { buildCaseDossier } from "./case-dossier-export";
import { buildDistributionClaimsFromReconRows } from "./claims-multidim-sync";
import {
  buildBankPayoutCsv, buildEscrowRegisterCsv, employeeDistributionClaims, listDistributionBatches,
  listDistributionBatchItems, loadDistributionSources, loadSupplementalDistribution,
  saveDistributionBatch, saveDistributionReceipt, saveSupplementalDistribution,
} from "./distribution-execution";
import { estateCollateralInputs, estateDistributionCosts, estateExpenseTotal, listEstateAssets, saveEstateAsset, saveEstateExpense } from "./estate-ledger";
import { loadReorgExecution, saveReorgInvestor, saveReorgMilestone, saveReorgSupervisionReport, summarizeReorgExecution } from "./reorg-execution";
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

  const inspector = new Surreal({ websocketImpl: CloseBoundedWebSocket });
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

  localSurrealTest("往来 CSV 按申报或全案导出补正、回复、结论版本及异议，并保护公式单元格", async () => {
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
      CREATE claim_decision:own_v1 SET submission_id = claim_submission:own, version = 1, reason = "材料已确认",
        confirmed_principal = 100, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 20;
      CREATE claim_decision:own_v2 SET submission_id = claim_submission:own, version = 2, reason = "复核调整确认",
        confirmed_principal = 120, confirmed_interest = 10, confirmed_penalty = 0, unconfirmed_amount = 0;
      CREATE claim_objection:b_own SET target_submission_id = claim_submission:own, objector_roster_id = creditor_roster:own,
        objector_name = "甲公司", kind = "self", grounds = "=请复核金额", requested_amount = 0, created_at = d"2026-12-01T02:00:00Z";
      CREATE claim_objection:a_incoming SET target_submission_id = claim_submission:own, objector_roster_id = creditor_roster:other,
        objector_name = "乙公司", kind = "cross_creditor", grounds = "他户对甲申报的理由", created_at = d"2026-12-01T02:00:00Z";
      CREATE claim_objection:c_outgoing SET target_submission_id = claim_submission:other, objector_roster_id = creditor_roster:own,
        objector_name = "甲公司", kind = "cross_creditor", grounds = "甲对他户申报的理由", created_at = d"2026-12-01T01:00:00Z";
      UPDATE claim_objection:b_own SET status = "litigation_pending", manager_reply = "@已转确权诉讼",
        lawsuit_case_no = "-测试案号", replied_at = d"2026-12-02T02:00:00Z";
    `);
    const single = await buildClaimCorrespondenceCsv(conn, "claim_submission:own");
    const whole = await buildClaimCorrespondenceCsv(conn);
    const rows = (csv: string) => csv.trim().split("\r\n").slice(1).map((line) => line.split(","));
    const singleRows = rows(single);
    expect(singleRows.map((row) => row[0])).toEqual(Array<string>(6).fill("OWN"));
    expect(singleRows.map((row) => [row[3], row[8], row[13]])).toEqual([
      ["补正要求", "", "'=请补充合同"], ["补正回复", "", "已回复"],
      ["审查结论", "1", "材料已确认"], ["审查结论", "2", "复核调整确认"],
      ["异议", "", "他户对甲申报的理由"], ["异议", "", "'=请复核金额"],
    ]);
    expect(singleRows[1]?.[7]).toBe("回复.pdf");
    expect(singleRows.filter((row) => row[3] === "异议")).toEqual([
      ["OWN", "甲公司", localTimestamp("2026-12-01T02:00:00.000Z"), "异议", "claim_objection:a_incoming", "", "", "", "", "", "", "", "",
        "他户对甲申报的理由", "claim_submission:own", "他户异议", "乙公司", "待复核", "", "", "", ""],
      ["OWN", "甲公司", localTimestamp("2026-12-01T02:00:00.000Z"), "异议", "claim_objection:b_own", "", "", "", "", "", "", "", "",
        "'=请复核金额", "claim_submission:own", "本人异议", "甲公司", "确权诉讼中", "0", "'@已转确权诉讼",
        localTimestamp("2026-12-02T02:00:00.000Z"), "'-测试案号"],
    ]);
    expect(whole).toContain("乙公司专用");
    expect(rows(whole).filter((row) => row[3] === "异议").map((row) => [row[0], row[4]])).toEqual([
      ["OTHER", "claim_objection:c_outgoing"], ["OWN", "claim_objection:a_incoming"], ["OWN", "claim_objection:b_own"],
    ]);
    expect(single + whole).not.toContain("不要导出内部笔记");

    // 验证 loadReconciliation 能拉取最高 version 的最新 claim_decision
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
  expect(caseWorkflowSteps(progress, after).slice(-2).map(({ key }) => key)).toEqual(["payout", "outcome"]);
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
  await expect(saveDistributionBatch(conn, "测试执行", String(approval!.id), result)).rejects.toThrow();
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
  await expect(saveDistributionReceipt(conn, proposedRelease!, "未决不可划付", "released", "测试法院文书"))
    .rejects.toThrow("invalid receipt transition");
  await conn.query(`UPDATE claim_objection:distribution SET status = "withdrawn", replied_at = time::now();`);
  await saveDistributionReceipt(conn, proposedRelease!, "测试解除提存回单", "released", "已撤回异议，可解付");
  expect((await listDistributionBatchItems(conn, batch))[2]).toMatchObject({
    payout_status: "released", receipt_no: "测试解除提存回单", escrow_receipt_no: "测试提存回单",
  });
}, 30_000);


localSurrealTest("distribution-execution：未决冲回、顺位追加分配与并发资金占用", async () => {
  const { conn } = await setupWorkspace();
  await saveBankruptcyCase(conn, {
    case_name: "提存追加测试", procedure_type: "liquidation", last_distribution_notice_date: "2026-08-31",
  });
  await conn.query(`
    CREATE creditor_roster:worker_a SET name = "职工甲", subject_type = "person", identity_code = "WORKER-A";
    CREATE creditor_roster:worker_b SET name = "职工乙", subject_type = "person", identity_code = "WORKER-B";
    CREATE creditor_payout_account SET roster_id = creditor_roster:worker_a, account_name = "职工甲",
      bank_name = "测试银行", account_number = "000000005013";
    CREATE creditor_payout_account SET roster_id = creditor_roster:worker_b, account_name = "职工乙",
      bank_name = "测试银行", account_number = "000000005014";
    CREATE creditor_roster:losing SET name = "败诉债权人", subject_type = "person", identity_code = "FIXTURE-LOSS";
    CREATE claim_submission:losing SET roster_id = creditor_roster:losing, identity_code = "FIXTURE-LOSS",
      status = "submitted", portal_stage = "under_review", principal = 45;
  `);
  await publishClaimDecision(conn, "claim_submission:losing", {
    confirmedPrincipal: 0, confirmedInterest: 0, confirmedPenalty: 0, unconfirmedAmount: 45, reason: "不予确认",
  });
  await conn.query(`
    CREATE claim_objection:loss SET target_submission_id = claim_submission:losing, objector_roster_id = creditor_roster:losing,
      objector_name = "败诉债权人", kind = "self", grounds = "争议测试";
    UPDATE claim_objection:loss SET status = "litigation_pending", lawsuit_case_no = "确权测试案", replied_at = time::now();
  `);
  const result = calculateClaimsDistribution({
    availableEstate: 60, bankruptcyCosts: 0,
    payoutRosterIds: new Set(["creditor_roster:worker_a", "creditor_roster:worker_b"]),
    claims: [
      { creditorName: "职工甲", identityCode: "WORKER-A", rosterId: "creditor_roster:worker_a", claimNature: "employee", confirmedAmount: 15 },
      { creditorName: "职工乙", identityCode: "WORKER-B", rosterId: "creditor_roster:worker_b", claimNature: "employee", confirmedAmount: 15 },
      { creditorName: "败诉债权人", identityCode: "FIXTURE-LOSS", rosterId: "creditor_roster:losing", submissionId: "claim_submission:losing",
        claimNature: "employee", confirmedAmount: 0, unconfirmedAmount: 45, portalStage: "litigation_pending" },
      { creditorName: "普通债权人", identityCode: "ORDINARY", confirmedAmount: 60 },
    ],
  });
  await saveCourtRuling(conn, { ruling_type: "distribution_approval", ruling_number: "认可测试裁定", ruled_at: "2026-09-01" });
  await saveCourtRuling(conn, { ruling_type: "closure", ruling_number: "终结测试裁定", ruled_at: "2026-09-30" });
  const approval = (await listCourtRulings(conn)).find((row) => row.ruling_type === "distribution_approval")!;
  const batch = await saveDistributionBatch(conn, "首次分配", String(approval.id), result);
  let items = await listDistributionBatchItems(conn, batch);
  const reserve = items.find((row) => row.is_disputed_reserve)!;
  expect(reserve).toMatchObject({ allocated_amount: 36, disposition: "escrow_litigation", payout_status: "pending" });
  await saveDistributionReceipt(conn, reserve, "提存-R1", "escrowed");
  expect(await loadBankruptcyDeadlineFacts(conn)).toMatchObject({ closureDate: "2026-09-30", hasOpenLitigationEscrow: true });
  items = await listDistributionBatchItems(conn, batch);
  const escrowed = items.find((row) => row.is_disputed_reserve)!;
  await expect(conn.query("UPDATE $id SET payout_status = 'forfeited', receipt_no = 'RETURN-R1';", { id: escrowed.id }))
    .rejects.toThrow("invalid receipt transition");
  await expect(conn.query("UPDATE $id SET payout_status = 'forfeited', judgment_note = '生效判决', receipt_no = NONE;", { id: escrowed.id }))
    .rejects.toThrow("invalid receipt transition");
  await expect(saveDistributionReceipt(conn, escrowed, "转账-R1", "released", "判决")).rejects.toThrow("invalid receipt transition");
  await saveDistributionReceipt(conn, escrowed, "冲回-R1", "forfeited", "法院生效判决驳回");
  expect(await loadBankruptcyDeadlineFacts(conn)).toMatchObject({ hasOpenLitigationEscrow: false });

  const preview = (await loadSupplementalDistribution(conn, batch))!;
  expect(preview).toMatchObject({ poolAmount: 36, allocatedAmount: 36, remainingPool: 0 });
  expect(preview.rows.map((row) => [row.priority_tier, row.allocated_amount, row.disposition])).toEqual([
    ["第一顺位·职工", 3, "payable"], ["第一顺位·职工", 3, "payable"], ["第三顺位·普通", 30, "escrow_unclaimed"],
  ]);
  const ordinary = items.find((row) => row.creditor_name === "普通债权人")!;
  await expect(conn.query(`CREATE distribution_batch_item SET batch_name = '超额', ruling_id = $ruling, line_no = 1,
    parent_batch_name = $batch, original_item_id = $original, creditor_name = $creditor, identity_hint = $hint,
    priority_tier = '第三顺位·普通', confirmed_amount = 60, allocated_amount = 37, disposition = 'escrow_unclaimed';`,
  { ruling: ordinary.ruling_id, batch, original: ordinary.id, creditor: ordinary.creditor_name, hint: ordinary.identity_hint }))
    .rejects.toThrow("supplemental funds or claim balance exceeded");

  const registered = await Promise.allSettled([
    saveSupplementalDistribution(conn, "第二次追加分配甲", preview),
    saveSupplementalDistribution(conn, "第二次追加分配乙", preview),
  ]);
  expect(registered.map((entry) => entry.status).sort()).toEqual(["fulfilled", "rejected"]);
  const saved = registered.find((entry) => entry.status === "fulfilled")!.value;
  expect(await loadSupplementalDistribution(conn, batch)).toBeNull();
  expect(await listDistributionBatches(conn)).toHaveLength(2);
  const childRows = await listDistributionBatchItems(conn, saved);
  expect(childRows.every((row) => row.parent_batch_name === batch && String(row.ruling_id) === String(approval.id))).toBe(true);
  expect((await buildBankPayoutCsv(conn, saved)).content).toContain("职工甲,测试银行,");
  await saveDistributionReceipt(conn, childRows[0]!, "银行-S1");
  const remainingCsv = (await buildBankPayoutCsv(conn, saved)).content;
  expect(remainingCsv).toContain("职工乙,测试银行,");
  expect(remainingCsv).not.toContain("职工甲");
  expect(remainingCsv).not.toContain("败诉债权人");
  expect(remainingCsv).not.toContain("普通债权人");
}, 30_000);

localSurrealTest("reorg-execution 与 case-dossier-export：监督台账、转清算和全案 Markdown 脱敏", async () => {
  const { conn } = await setupWorkspace();
  const identity = "320102198805120018";
  const bank = "6222020212345678901";
  const creditCode = "91320100MA01HC001X";
  await saveBankruptcyCase(conn, {
    case_name: "卷宗验收重整", procedure_type: "reorganization", acceptance_date: "2026-01-31", filing_deadline: "2026-03-15",
    first_meeting_date: "2026-03-20", claims_table_published_date: "2026-03-17", court_approved_remuneration: 19.75,
  });
  await saveCourtRuling(conn, {
    ruling_type: "reorg_cramdown", ruling_number: "（2026）测试破1号", ruled_at: "2026-04-01", summary: `证件号 ${identity}`,
  });
  await saveReorgInvestor(conn, {
    investor_name: "测试重整投资人", investor_role: "financial", committed_amount: 100,
    paid_amount: 25, deposit_amount: 10, status: "performing", contact_note: `账号：${bank}`,
  });
  await saveReorgMilestone(conn, {
    installment_title: "第1期计划", target_group: "职工组", due_date: "2026-05-01", planned_amount: 100,
    actual_paid_amount: 50, status: "partial",
  });
  await saveReorgMilestone(conn, {
    installment_title: "第2期计划", target_group: "普通组", due_date: "2026-07-01", planned_amount: 100,
    actual_paid_amount: 150, status: "completed", supervision_note: `核验银行账号 ${bank}`,
  });
  const ledger = await loadReorgExecution(conn);
  const investor = ledger.investors[0]!;
  await saveReorgInvestor(conn, { ...investor, status: "defaulted" }, investor);
  await expect(saveReorgInvestor(conn, { ...investor, paid_amount: 100 }, investor)).rejects.toThrow("台账记录已更新");
  const report = ledger.report!;
  await saveReorgSupervisionReport(conn, `监督期间已汇总回款，公司证件 ${creditCode}`, report.updated_at);
  const updated = await loadReorgExecution(conn);
  expect(summarizeReorgExecution(updated.investors, updated.milestones, "2026-06-01")).toMatchObject({
    investment: { actual: 25, pct: 25 }, repayment: { planned: 200, actual: 200, pct: 75 }, defaultedInvestors: 1, atRiskMilestones: 1,
  });
  const facts = (await loadBankruptcyDeadlineFacts(conn))!;
  expect(facts.reorgPlanApproved).toBe(true);
  expect(evaluateBankruptcyDeadlines({ ...facts, referenceDate: "2026-03-20" }).map(({ dueDate }) => dueDate)).toEqual([
    "2026-02-25", "2026-03-15", "2026-03-05", "2026-04-01",
  ]);
  await convertCaseToLiquidation(conn, (await loadBankruptcyCase(conn))!, {
    ruling_number: "（2026）测试破2号", ruled_at: "2026-06-01", summary: "法院依据第93条终止重整",
  });
  expect((await loadBankruptcyCase(conn))?.procedure_type).toBe("liquidation");
  await conn.query(`
    CREATE roster_meeting:archived SET title = "历史债权人会议", scheduled_at = d"2026-03-20T02:00:00Z",
      ended_at = d"2026-03-20T04:00:00Z", archived_at = d"2026-03-20T05:00:00Z",
      roster_sheet = sheet:archived, display_field = "name", admission = "direct", status = "closed", created_by = "fixture";
    CREATE meeting_note:archived SET title = "历史债权人会议", kind = "roster", host = user:archive,
      started_at = d"2026-03-20T02:00:00Z", minutes_status = "ready", minutes = { summary: "审议通过财产变价方案" };
  `);
  await saveEmployeeClaim(conn, {
    employee_name: "已公示职工", identity_code: identity, wage_amount: 30, compensation_amount: 5,
    publicity_status: "publicized", bank_name: "测试银行", account_name: "已公示职工", account_number: bank,
  });
  await saveEmployeeClaim(conn, { employee_name: "草稿私有职工", wage_amount: 100, compensation_amount: 0, publicity_status: "draft" });
  await conn.query(`
    CREATE creditor_roster:dossier SET name = "卷宗异议人", subject_type = "person", identity_code = $code;
    CREATE claim_submission:dossier SET roster_id = creditor_roster:dossier, identity_code = $code,
      status = "submitted", portal_stage = "under_review";
  `, { code: identity });
  await publishClaimDecision(conn, "claim_submission:dossier", {
    confirmedPrincipal: 30, confirmedInterest: 0, confirmedPenalty: 0, unconfirmedAmount: 10, reason: "部分审定",
  });
  await conn.query(`
    CREATE claim_objection:dossier SET target_submission_id = claim_submission:dossier, objector_roster_id = creditor_roster:dossier,
      objector_name = "卷宗异议人", kind = "self", grounds = "卷宗异议测试", requested_amount = 10;
    UPDATE claim_objection:dossier SET status = "litigation_pending", lawsuit_case_no = "（2026）测试破3号", replied_at = time::now();
    UPDATE claim_objection:dossier SET status = "withdrawn", replied_at = time::now();
  `);
  await saveEstateAsset(conn, {
    asset_name: "测试银行存款", category: "cash", status: "realized", appraisal_value: 123456789,
    realized_net_value: 123456789, note: `银行账号 ${bank} ![远程图片](https://images.invalid/test.png)`,
  });
  await saveEstateExpense(conn, { title: "清算审计费", kind: "bankruptcy_cost", amount: 10, paid: true });
  expect(estateDistributionCosts([{ title: "旧报酬", kind: "administrator_fee", amount: 30, paid: true }], 19.75).total).toBe(19.75);
  await saveCourtRuling(conn, { ruling_type: "distribution_approval", ruling_number: "卷宗分配裁定", ruled_at: "2026-06-03" });
  const distributionRuling = (await listCourtRulings(conn)).find((row) => row.ruling_type === "distribution_approval")!;
  const batch = await saveDistributionBatch(conn, "卷宗分配批次", String(distributionRuling.id), calculateClaimsDistribution({
    availableEstate: 5, bankruptcyCosts: 0, claims: [{ creditorName: "卷宗债权人", identityCode: identity, confirmedAmount: 8 }],
  }));
  await saveDistributionReceipt(conn, (await listDistributionBatchItems(conn, batch))[0]!, "提存-J1");
  const dossier = await buildCaseDossier(conn, new Date("2026-06-04T01:00:00Z"));
  expect(dossier.fileName).toBe("破产程序全案工作报告及电子卷宗归档目录.md");
  for (const value of ["终止重整并宣告破产", "重整投资人", "第1期计划", "监督期间已汇总回款",
    "已公示职工", "审议通过财产变价方案", "清算审计费", "卷宗分配批次", "提存-J1", "2026-03-05", "¥123456789.00", "¥19.75"]) {
    expect(dossier.content).toContain(value);
  }
  for (const value of [identity, bank, creditCode, "草稿私有职工", "![远程图片]"]) {
    expect(dossier.content).not.toContain(value);
  }
  expect(dossier.content).toContain("尾号 8901");
  expect(dossier.content).toContain("已登记案号的诉讼 1 笔，结案 1 笔");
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
