/**
 * 本地公司 SurrealDB fork 真机集成测试（PR 2）：
 * - 验证《债权人》与《债权申报》多维表按需创建 + 重复同步幂等性 + voting_weight / reviewed_amount 精确计算；
 * - 验证 decimal / date / reference 写入真实 SurrealDB 后可被 SELECT 与 AI aggregateRows 准确识别；
 * - 验证《破产财产分配测算》建表（8 业务列 / 10 物理字段）、快照覆盖写入、尾号脱敏、以及 aggregateRows 分组求和；
 * - 验证命中配额上限时返回友好中文提示。
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { Surreal } from "surrealdb";
import { CloseBoundedWebSocket } from "../../test-utils/close-bounded-websocket";

import { calculateClaimsDistribution } from "@surreal-ck/shared/claims-distribution";
import { loadTemplatePackScripts } from "@surreal-ck/shared/template-packs";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import {
  buildDistributionClaimsFromReconRows,
  syncClaimsToMultidimSheets,
  writeDistributionSheet,
} from "./claims-multidim-sync";
import { loadReconciliation, publishClaimDecision } from "./claims-reconcile";
import { listEmployeeClaims, saveEmployeeClaim, syncEmployeeClaimsToRoster } from "./bankruptcy-case";
import { employeeDistributionClaims } from "./distribution-execution";
import { runDashboardWidgetQuery } from "./dashboard-query";
import { resolveReferences } from "./reference-cache";
import { createBrowserConn, type SurrealConn } from "./surreal";

const localSurrealTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const opened: Surreal[] = [];
const stopJwks: Array<() => void> = [];
let serverProc: ReturnType<typeof Bun.spawn> | null = null;
let url = process.env.LOCAL_SURREAL_URL ?? "";
const NS = "main";
const auth = {
  username: process.env.LOCAL_SURREAL_ROOT_USER ?? "fixture",
  password: process.env.LOCAL_SURREAL_ROOT_PASS ?? crypto.randomUUID(),
};

async function allocatePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const addr = listener.address();
      if (!addr || typeof addr === "string") {
        listener.close();
        reject(new Error("failed to allocate port"));
        return;
      }
      listener.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

beforeAll(async () => {
  if (process.env.RUN_LOCAL_SURREALDB_TESTS !== "1" || url) return;
  const binary = process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`;
  const port = await allocatePort();
  url = `ws://127.0.0.1:${port}/rpc`;
  serverProc = Bun.spawn(
    [binary, "start", "--no-banner", "--log", "none", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", auth.username, "--pass", auth.password, "memory"],
    { stdout: "ignore", stderr: "ignore" },
  );
  for (let i = 0; i < 50; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break;
    } catch { /* wait */ }
    await Bun.sleep(50);
  }
});

afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((db) => db.close()));
  for (const stop of stopJwks.splice(0)) stop();
});

afterAll(async () => {
  if (serverProc) {
    serverProc.kill();
    await serverProc.exited;
  }
});

async function setupAdminWorkspace(realAdmin = false): Promise<{ conn: SurrealConn; root: Surreal }> {
  const database = `claims_sync_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  const root = new Surreal({ websocketImpl: CloseBoundedWebSocket });
  opened.push(root);
  await root.connect(url, { authentication: auth });
  await root.query(`DEFINE NAMESPACE IF NOT EXISTS ${NS}; USE NS ${NS}; DEFINE DATABASE IF NOT EXISTS ${database};`).collect();
  await root.use({ namespace: NS, database });

  const keys = realAdmin ? await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) : undefined;
  let oidcJwksUrl = "https://issuer.example.test/jwks.json";
  if (keys) {
    const jwk = { ...await crypto.subtle.exportKey("jwk", keys.publicKey), kid: "fixture", alg: "ES256", use: "sig" };
    const jwks = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ keys: [jwk] }) });
    stopJwks.push(() => jwks.stop(true));
    oidcJwksUrl = `http://127.0.0.1:${jwks.port}/jwks.json`;
  }
  for (const script of await loadTemplateScripts({ oidcJwksUrl })) {
    await root.query(script.sql).collect();
  }
  for (const pack of await loadTemplatePackScripts({ selectedPacks: ["bankruptcy-claims"] })) {
    await root.query(pack.sql).collect();
  }

  // 创建管理员 user 并启用测试用 RECORD access（与前端 admin 会话一致，含 $auth.is_admin = true）
  await root.query(`
    CREATE user:admin SET email = "admin@example.test", kind = "human", is_admin = true;
    CREATE user:member SET email = "member@example.test", kind = "human", is_admin = false;
    DEFINE ACCESS OVERWRITE member_record ON DATABASE TYPE RECORD
      SIGNIN (SELECT * FROM user WHERE email = $email)
      DURATION FOR SESSION 1h;
    UPDATE resource_quota_plan:plus SET max_sheets = 20, max_fields_per_sheet = 40, max_records_per_sheet = 10000;
  `).collect();

  const admin = new Surreal({ websocketImpl: CloseBoundedWebSocket });
  opened.push(admin);
  if (keys) {
    await admin.connect(url);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const payload = encode({
      ns: NS, db: database, ac: "admin", RL: ["Owner"], sub: "owner", email: "owner@example.test",
      iss: new URL(oidcJwksUrl).origin, exp: Math.floor(Date.now() / 1000) + 120,
    });
    const data = `${encode({ alg: "ES256", kid: "fixture" })}.${payload}`;
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, new TextEncoder().encode(data));
    await admin.authenticate(`${data}.${Buffer.from(signature).toString("base64url")}`);
  } else {
    await admin.connect(url, { authentication: auth, namespace: NS, database });
  }
  return { conn: createBrowserConn(admin), root };
}

describe("PR 2 · 债权多维表同步与破产财产分配测算（真实 SurrealDB fork）", () => {
  localSurrealTest("部分审定优先扣除劣后子项，零审定额仍写入债权申报表", async () => {
    const { conn, root } = await setupAdminWorkspace();
    await root.query(`
      CREATE creditor_roster:mixed SET subject_type = "enterprise", name = "示例债权人", identity_code = "FIXTURE1001";
      CREATE claim_submission:mixed SET roster_id = creditor_roster:mixed, identity_code = "FIXTURE1001",
        principal = 450000, status = "submitted", portal_stage = "decision_published", submitted_at = time::now(),
        claim_items = [
          { title: "货款", nature: "ordinary", principal: 400000 },
          { title: "违约金", nature: "subordinated", principal: 50000 }
        ];
      CREATE claim_decision SET submission_id = claim_submission:mixed, version = 1,
        confirmed_principal = 400000, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 50000,
        reason = "劣后部分不予确认";
    `).collect();
    const { rows } = await loadReconciliation(conn);
    expect(rows[0]?.claim_items.map((item) => item.nature)).toEqual(["ordinary", "subordinated"]);
    let key = 0;
    const synced = await syncClaimsToMultidimSheets(conn, { rows }, { generateKey: () => `mixed_${++key}` });
    const claims = await conn.query<{ claim_nature: string; reviewed_amount: number }>(
      "SELECT claim_nature, reviewed_amount FROM type::table($table) ORDER BY reviewed_amount DESC;",
      { table: synced.claimsTableName },
    );
    expect(claims.map(({ claim_nature, reviewed_amount }) => [claim_nature, Number(reviewed_amount)])).toEqual([
      ["普通债权", 400_000], ["劣后债权", 0],
    ]);
    expect(buildDistributionClaimsFromReconRows(rows)).toMatchObject([{ claimNature: "普通债权", confirmedAmount: 400_000 }]);
  });

  localSurrealTest("同步按需建表、幂等 Upsert、升级结论重同步不重复、且可被 aggregateRows 准确聚合", async () => {
    const { conn, root } = await setupAdminWorkspace();

    await root.query(`
      CREATE creditor_roster:hc SET subject_type = "enterprise", name = "华辰建设有限公司", identity_code = "91320100MA01HC001X",
        contact_name = "张明", contact_channel = "13800001001";
      CREATE creditor_roster:li SET subject_type = "person", name = "李某", identity_code = "320102198805120018";
      CREATE creditor_roster:sub SET subject_type = "enterprise", name = "盛达咨询", identity_code = "92320100MA05SD005N";

      CREATE claim_submission:hc SET
        roster_id = creditor_roster:hc,
        identity_code = "91320100MA01HC001X",
        principal = 1000000,
        fixed_interest = 0,
        penalty = 0,
        status = "submitted",
        portal_stage = "under_review",
        submitted_at = d"2026-06-02T00:00:00Z",
        claim_items = [
          { title: "工程抵押款", nature: "secured", principal: 700000, fixed_interest: 0, penalty: 0, priority_claim: "不动产抵押", note: "他项权证" },
          { title: "普通货款", nature: "ordinary", principal: 300000, fixed_interest: 0, penalty: 0 }
        ];
      CREATE claim_attachment:hc1 SET submission_id = claim_submission:hc, attachment_type = "contract",
        file_name = "抵押合同.pdf", content_type = "application/pdf", byte_size = 1024, storage_key = "k/1", uploaded_at = d"2026-06-02T00:00:00Z";

      CREATE claim_submission:li SET
        roster_id = creditor_roster:li,
        identity_code = "320102198805120018",
        principal = 150000,
        status = "submitted",
        portal_stage = "under_review",
        submitted_at = d"2026-06-05T00:00:00Z",
        claim_items = [
          { title: "欠发工资", nature: "employee", principal: 150000, fixed_interest: 0, penalty: 0 }
        ];

      CREATE claim_submission:sub SET
        roster_id = creditor_roster:sub,
        identity_code = "92320100MA05SD005N",
        principal = 80000,
        status = "submitted",
        portal_stage = "under_review",
        submitted_at = d"2026-06-06T00:00:00Z",
        claim_items = [
          { title: "劣后罚息", nature: "other", principal: 80000, fixed_interest: 0, penalty: 0, note: "劣后债权" }
        ];

      CREATE claim_decision SET submission_id = claim_submission:hc, version = 1,
        confirmed_principal = 900000, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 100000,
        reason = "部分扣减未签收款项";
      CREATE claim_decision SET submission_id = claim_submission:li, version = 1,
        confirmed_principal = 150000, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 0,
        reason = "工资债权全额确认";
      CREATE claim_decision SET submission_id = claim_submission:sub, version = 1,
        confirmed_principal = 80000, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 0,
        reason = "确认为劣后债权";
    `).collect();

    const recon1 = await loadReconciliation(conn);
    const sync1 = await syncClaimsToMultidimSheets(
      conn,
      { rows: recon1.rows, findings: recon1.findings },
      { generateKey: (() => { let i = 0; return () => `t1_${++i}`; })() },
    );

    expect(sync1.createdSheetsCount).toBe(2);
    expect(sync1.syncedCreditors).toBe(3);
    expect(sync1.syncedClaims).toBe(4);

    // 验证字段在真实 SurrealDB 类型系统下是 number / datetime / record
    const typedClaims = await conn.query<{
      declared_amount: number;
      reviewed_amount: number;
      claim_nature: string;
      review_status: string;
      creditor_type: string;
      date_type: string;
      amount_type: string;
    }>(`SELECT declared_amount, reviewed_amount, claim_nature, review_status,
               type::of(creditor) AS creditor_type,
               type::of(declared_date) AS date_type,
               type::of(reviewed_amount) AS amount_type
        FROM ${sync1.claimsTableName};`);
    expect(typedClaims).toHaveLength(4);
    expect(typedClaims.every((r) => r.creditor_type === "record")).toBe(true);
    expect(typedClaims.every((r) => r.date_type === "datetime")).toBe(true);
    expect(typedClaims.every((r) => r.amount_type === "int" || r.amount_type === "float" || r.amount_type === "decimal")).toBe(true);

    // 普通债权按旧结论比例回填。担保、职工与劣后债权的审定额不计入表决权。
    const creditors1 = await conn.query<{ creditor_name: string; voting_weight: number }>(
      `SELECT creditor_name, voting_weight FROM ${sync1.creditorsTableName};`,
    );
    const weightByName = Object.fromEntries(creditors1.map((c) => [c.creditor_name, Number(c.voting_weight)]));
    expect(weightByName["华辰建设有限公司"]).toBe(270000);
    expect(weightByName["李某"]).toBe(0);
    expect(weightByName["盛达咨询"]).toBe(0);

    // 验证引用列可被 resolveReferences 解析，且仪表盘聚合查询可对同步后的《债权申报》正确求和与分组
    const rawClaimsRows = await conn.query<{ creditor: unknown }>(
      `SELECT creditor FROM ${sync1.claimsTableName};`,
    );
    const resolvedRefs = await resolveReferences(
      conn,
      rawClaimsRows.map((r) => String(r.creditor)),
      { [sync1.creditorsTableName]: "creditor_name" },
    );
    expect(resolvedRefs.map((r) => r.primaryLabel)).toContain("华辰建设有限公司");

    const sumWidgetResult = await runDashboardWidgetQuery(conn, {
      id: "w-sum",
      title: "总审定金额",
      viewType: "kpi",
      grid: { x: 0, y: 0, w: 4, h: 1 },
      spec: {
        sourceTables: [sync1.claimsTableName],
        baseTable: sync1.claimsTableName,
        metric: { op: "sum", field: "reviewed_amount" },
      },
    });
    expect(Number((sumWidgetResult.result as { value: unknown }).value)).toBe(1130000);

    const groupWidgetResult = await runDashboardWidgetQuery(conn, {
      id: "w-group",
      title: "按性质汇总审定金额",
      viewType: "bar",
      grid: { x: 0, y: 1, w: 6, h: 2 },
      spec: {
        sourceTables: [sync1.claimsTableName],
        baseTable: sync1.claimsTableName,
        metric: { op: "sum", field: "reviewed_amount" },
        dimensions: [{ field: "claim_nature" }],
      },
    });
    expect((groupWidgetResult.result as { rows: unknown[] }).rows).toHaveLength(4);

    // 发布 v2 结论后再次同步：验证幂等（行数仍为 3 户债权人 / 4 笔申报，绝无重复行）且数值更新
    await root.query(`
      CREATE claim_decision SET submission_id = claim_submission:hc, version = 2,
        confirmed_principal = 1000000, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 0,
        reason = "复核全额确认";
    `).collect();

    const recon2 = await loadReconciliation(conn);
    const sync2 = await syncClaimsToMultidimSheets(conn, { rows: recon2.rows, findings: recon2.findings });
    expect(sync2.createdSheetsCount).toBe(0);
    expect(sync2.creditorsTableName).toBe(sync1.creditorsTableName);
    expect(sync2.claimsTableName).toBe(sync1.claimsTableName);

    const creditors2 = await conn.query<{ creditor_name: string; voting_weight: number }>(
      `SELECT creditor_name, voting_weight FROM ${sync1.creditorsTableName};`,
    );
    expect(creditors2).toHaveLength(3);
    expect(Number(creditors2.find((c) => c.creditor_name === "华辰建设有限公司")?.voting_weight)).toBe(300000);

    const claims2 = await conn.query<{ review_status: string; reviewed_amount: number }>(
      `SELECT review_status, reviewed_amount FROM ${sync1.claimsTableName};`,
    );
    expect(claims2).toHaveLength(4);
    expect(claims2.reduce((s, r) => s + Number(r.reviewed_amount), 0)).toBe(1230000);

    // 测算并写入《破产财产分配测算》多维表
    const distInputs = buildDistributionClaimsFromReconRows(recon2.rows);
    const distResult = calculateClaimsDistribution({
      availableEstate: 350000, // 扣 50000 费用剩 300000；职工 150000 全额 -> 普通剩 150000
      bankruptcyCosts: 50000,
      securedCollateralValue: 500000, // 担保 700000 仅受偿 500000，差额 200000 转普通（总普通 = 200000 + 300000 = 500000，清偿率 30%）
      claims: distInputs,
    });

    const distWrite1 = await writeDistributionSheet(conn, distResult, {
      generateKey: (() => { let j = 0; return () => `d1_${++j}`; })(),
    });
    expect(distWrite1.createdSheet).toBe(true);
    expect(distWrite1.tableName).toMatch(/^ent_dist_/);
    expect(distWrite1.writtenRows).toBe(4); // 担保优先(hc) + 第一顺位(li) + 第三顺位(hc) + 劣后(sub)

    // 再次写入新测算（不同参数）：复用同一张表且清空旧快照
    const distResult2 = calculateClaimsDistribution({
      availableEstate: 600000,
      bankruptcyCosts: 50000,
      securedCollateralValue: 700000,
      claims: distInputs,
    });
    const distWrite2 = await writeDistributionSheet(conn, distResult2);
    expect(distWrite2.createdSheet).toBe(false);
    expect(distWrite2.sheetId).toBe(distWrite1.sheetId);

    const distRowsInDb = await conn.query<Record<string, unknown>>(
      `SELECT * FROM ${distWrite2.tableName};`,
    );
    expect(distRowsInDb).toHaveLength(4);
    // 脱敏检验：绝不存完整证件号
    expect(JSON.stringify(distRowsInDb)).not.toContain("91320100MA01HC001X");
    expect(JSON.stringify(distRowsInDb)).not.toContain("320102198805120018");
    expect(JSON.stringify(distRowsInDb)).toContain("尾号 001X");

    // 验证仪表盘按清偿顺位分组求和可正确识别《破产财产分配测算》decimal 与 single_select 列
    const distGroupResult = await runDashboardWidgetQuery(conn, {
      id: "w-dist-tier",
      title: "按顺位汇总分配额",
      viewType: "bar",
      grid: { x: 0, y: 0, w: 6, h: 2 },
      spec: {
        sourceTables: [distWrite2.tableName],
        baseTable: distWrite2.tableName,
        metric: { op: "sum", field: "allocated_amount" },
        dimensions: [{ field: "priority_tier" }],
      },
    });
    const distGroups = (distGroupResult.result as { rows: Array<{ key: string; label: string; value: number }> }).rows;
    expect(distGroups).toHaveLength(4);
    expect(distGroups.reduce((s, g) => s + Number(g.value), 0)).toBe(1150000);
  }, 30_000);

  localSurrealTest("命中 legacy 记录配额上限时写入回滚并抛出友好中文提示", async () => {
    const { conn, root } = await setupAdminWorkspace();
    await root.query(`
      UPDATE resource_quota_plan:plus SET max_sheets = 20, max_fields_per_sheet = 40, max_records_per_sheet = 2;
    `).collect();

    const distResult = calculateClaimsDistribution({
      availableEstate: 300,
      bankruptcyCosts: 0,
      securedCollateralValue: 0,
      claims: [
        { creditorName: "甲", identityCode: "ID0001", claimNature: "普通债权", confirmedAmount: 100 },
        { creditorName: "乙", identityCode: "ID0002", claimNature: "普通债权", confirmedAmount: 100 },
        { creditorName: "丙", identityCode: "ID0003", claimNature: "普通债权", confirmedAmount: 100 },
      ],
    });

    await expect(writeDistributionSheet(conn, distResult)).rejects.toThrow("记录数已达上限");
  }, 30_000);
});

localSurrealTest("逐笔审定同步真实金额和状态，为原有债权人表追加重整组摘要", async () => {
  const { conn, root } = await setupAdminWorkspace();
  const natures = ["ordinary", "secured", "secured", "employee", "tax", "subordinated"] as const;
  const claimItems = natures.map((nature, index) => ({ title: `明细 ${index}`, nature, principal: 100 }));
  await root.query(`
    CREATE creditor_roster:itemized SET subject_type = "enterprise", name = "逐笔审定测试户", identity_code = "fixture-itemized";
    CREATE claim_submission:itemized SET roster_id = creditor_roster:itemized, identity_code = "fixture-itemized",
      principal = 600, status = "submitted", portal_stage = "under_review", claim_items = $claimItems;
  `, { claimItems }).collect();
  let key = 0;
  const initial = await loadReconciliation(conn);
  const sheets = await syncClaimsToMultidimSheets(conn, initial, { generateKey: () => `itemized_${++key}` });
  await root.query(`
    REMOVE FIELD reorg_group_summary ON TABLE ${sheets.creditorsTableName};
    UPDATE ${sheets.creditorsSheetId} SET column_defs = array::filter(column_defs, |$col| $col.key != "reorg_group_summary");
  `).collect();

  const confirmed = [100, 65, 40, 0, 20, 0];
  const draft = {
    confirmedPrincipal: undefined, confirmedInterest: undefined, confirmedPenalty: undefined, unconfirmedAmount: undefined,
    reason: "按凭证分笔审定", temporaryVotingWeight: 12.5, temporaryVotingNote: "法院临时核定",
    itemDecisions: claimItems.map(({ title, nature }, index) => ({
      item_index: index, title, nature, confirmed_principal: confirmed[index]!,
      confirmed_interest: 0, confirmed_penalty: 0, unconfirmed_amount: 100 - confirmed[index]!,
      ...(index === 2 && { waived_priority: true, voting_group: "普通组" }),
      ...(index === 0 && { voting_group: "普通组" }),
      ...(index === 1 && { collateral_tag: "担保财产" }),
    })).reverse(),
  };
  await expect(publishClaimDecision(conn, "claim_submission:itemized", { ...draft, itemDecisions: draft.itemDecisions.slice(1) }))
    .rejects.toThrow("item coverage mismatch");
  await expect(publishClaimDecision(conn, "claim_submission:itemized", { ...draft, temporaryVotingWeight: -1 })).rejects.toThrow();
  await publishClaimDecision(conn, "claim_submission:itemized", draft);
  const after = await loadReconciliation(conn);
  expect(after.rows[0]?.latest_decision).toMatchObject({
    version: 1, confirmed_principal: 225, unconfirmed_amount: 375,
    temporary_voting_weight: 12.5, temporary_voting_note: "法院临时核定", item_decisions: draft.itemDecisions,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await syncClaimsToMultidimSheets(conn, after)).createdSheetsCount).toBe(0);
  }
  const [creditor] = await conn.query<{ voting_weight: number; reorg_group_summary: string }>(
    `SELECT voting_weight, reorg_group_summary FROM ${sheets.creditorsTableName};`,
  );
  expect(creditor?.voting_weight).toBe(12.5);
  expect(creditor?.reorg_group_summary).toBe("有财产担保债权 65.00；税款债权 20.00；普通债权 12.50");
  const [sheet] = await conn.query<{ column_defs: Array<{ key: string }> }>(`SELECT column_defs FROM ${sheets.creditorsSheetId};`);
  expect(sheet?.column_defs.filter((column) => column.key === "reorg_group_summary")).toHaveLength(1);
  const claims = await conn.query<{ reviewed_amount: number; review_status: string }>(
    `SELECT reviewed_amount, review_status FROM ${sheets.claimsTableName} ORDER BY reviewed_amount DESC;`,
  );
  expect(claims.map((claim) => [claim.reviewed_amount, claim.review_status])).toEqual([
    [100, "已审定"], [65, "部分审定"], [40, "部分审定"], [20, "部分审定"], [0, "不予审定"], [0, "不予审定"],
  ]);
}, 30_000);

localSurrealTest("职工同步使用真实管理员身份，幂等写入分组和银行账户", async () => {
  const { conn } = await setupAdminWorkspace(true);
  const employee = {
    employee_name: "测试职工", wage_amount: 100.05, compensation_amount: 25.01,
    account_name: "测试职工", bank_name: "样本银行", account_number: "000033335555",
  };
  await saveEmployeeClaim(conn, { ...employee, publicity_status: "publicized" });
  await saveEmployeeClaim(conn, { ...employee, employee_name: "未公示职工", publicity_status: "draft" });
  expect(await syncEmployeeClaimsToRoster(conn)).toBe(1);
  expect(await syncEmployeeClaimsToRoster(conn)).toBe(1);
  const roster = await conn.query<{ id: unknown }>(`SELECT id, name, voting_weight, reorg_group_summary FROM creditor_roster;`);
  expect(roster).toMatchObject([{ name: "测试职工", voting_weight: 0, reorg_group_summary: "职工债权 125.06" }]);
  expect(await conn.query("SELECT account_name, account_number FROM creditor_payout_account;"))
    .toEqual([{ account_name: "测试职工", account_number: "000033335555" }]);
  const employees = await listEmployeeClaims(conn);
  expect(employeeDistributionClaims(employees, new Map())).toMatchObject([
    { rosterId: String(roster[0]?.id), confirmedAmount: 125.06, claimNature: "劳动债权" },
  ]);
  const synced = employees.find((row) => row.publicity_status === "publicized")!;
  await saveEmployeeClaim(conn, { ...employee, publicity_status: "objected" }, String(synced.id));
  expect(await syncEmployeeClaimsToRoster(conn)).toBe(0);
  expect(await conn.query("SELECT voting_weight, reorg_group_summary FROM creditor_roster;")).toEqual([{ voting_weight: 0 }]);
  expect(await conn.query("SELECT id FROM creditor_payout_account;")).toEqual([]);
}, 30_000);
