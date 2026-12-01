// 本地公司 fork 集成测试：对真实 workspace 模板跑对账的实际 SQL——
// loadReconciliation 并行读取（含 ORDER BY 投影约束）、finding UPSERT、
// supplement 追加与排序、ALLINSIDE 四类枚举断言。
//   "$HOME/.surrealdb/surreal" start --user root --pass root memory --bind 127.0.0.1:8000
//   SURREAL_BINARY="$HOME/.surrealdb/surreal" RUN_LOCAL_SURREALDB_TESTS=1 bun test src/lib/claims-reconcile.integration.test.ts
import { afterEach, describe, expect, test } from "bun:test";
import { Surreal } from "surrealdb";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import {
  buildClaimCorrespondenceCsv,
  loadReconciliation,
  saveFinding,
  sendSupplementRequest,
} from "./claims-reconcile";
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
