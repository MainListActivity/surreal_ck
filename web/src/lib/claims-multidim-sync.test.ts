import { describe, expect, test } from "bun:test";
import { DISTRIBUTION_SHEET_COLUMNS, calculateClaimsDistribution } from "@surreal-ck/shared/claims-distribution";
import type { QuotaApiWorkspaceView } from "@surreal-ck/shared/native-quota";
import type { ReconRow } from "./claims-reconcile";
import {
  allocateDecisionToItemsCents,
  buildDistributionClaimsFromReconRows,
  buildEvidenceNote,
  buildCreditorVotingSummary,
  deriveReviewStatus,
  deterministicSyncRecordKey,
  mapClaimItemNature,
  syncClaimsToMultidimSheets,
  writeDistributionSheet,
} from "./claims-multidim-sync";
import type { SurrealConn } from "./surreal";

function baseRow(overrides: Partial<ReconRow> = {}): ReconRow {
  return {
    identity_code: "91320100MA01HC001X",
    name: "华辰建设有限公司",
    subject_type: "enterprise",
    contact_name: "张明",
    contact_channel: "13800001001",
    roster_id: "creditor_roster:r1",
    submission_id: "claim_submission:s1",
    declared_principal: 1000,
    declared_fixed_interest: 100,
    declared_penalty: 50,
    declared_status: "submitted",
    claim_items: [],
    portal_stage: "under_review",
    submitted_at: "2026-06-02T00:00:00.000Z",
    manager_note: null,
    latest_decision: null,
    book_principal: 1000,
    book_interest: 100,
    calculation: null,
    attachments: [],
    categories: [],
    ...overrides,
  };
}

describe("claims-multidim-sync 纯逻辑", () => {
  test("逐笔审定按索引匹配，临时表决权替换已审定普通份额并保留其他分组", () => {
    const natures = ["ordinary", "secured", "secured", "employee", "tax", "subordinated", "other"] as const;
    const row = baseRow({
      claim_items: natures.map((nature, index) => ({
        nature, title: `明细 ${index}`, principal: 100, fixed_interest: null, penalty: null, priority_claim: null, note: null,
      })),
      latest_decision: {
        version: 1, confirmed_principal: 280, confirmed_interest: 0, confirmed_penalty: 0,
        unconfirmed_amount: 420, reason: "复核结果", published_at: null, temporary_voting_weight: 11.25,
        item_decisions: natures.map((nature, index) => ({
          item_index: index, title: `明细 ${index}`, nature, confirmed_principal: 10 * (index + 1),
          confirmed_interest: 0, confirmed_penalty: 0, unconfirmed_amount: 100 - 10 * (index + 1),
          ...(index === 2 && { waived_priority: true, voting_group: "普通组" }),
          ...(index === 0 && { voting_group: "普通组" }),
        })).reverse(),
      },
    });
    expect(allocateDecisionToItemsCents(row)?.itemCents).toEqual([1000, 2000, 3000, 4000, 5000, 6000, 7000]);
    expect(buildCreditorVotingSummary(row)).toMatchObject({ votingWeight: 11.25 });
    expect(buildCreditorVotingSummary(row)?.reorgGroupSummary).toContain("普通债权 11.25");
    expect(buildCreditorVotingSummary(row)?.reorgGroupSummary).toContain("有财产担保债权 20.00");
    expect(buildCreditorVotingSummary(row)?.reorgGroupSummary).not.toContain("普通组");
    expect(buildCreditorVotingSummary({ ...row, latest_decision: { ...row.latest_decision!, temporary_voting_weight: 0 } }))
      .toMatchObject({ votingWeight: 40 });
    expect(buildDistributionClaimsFromReconRows([row]).map((claim) => claim.confirmedAmount)).toEqual([10, 20, 30, 40, 50, 60, 70]);
  });

  test("deterministicSyncRecordKey 同一输入恒定且合法安全", () => {
    const k1 = deterministicSyncRecordKey("creditor::91320100MA01HC001X");
    const k2 = deterministicSyncRecordKey("creditor::91320100MA01HC001X");
    const k3 = deterministicSyncRecordKey("creditor::320102198805120018");
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k1).toMatch(/^sync_[0-9a-f]{24}$/);
  });

  test("mapClaimItemNature 映射到五类单选值", () => {
    expect(mapClaimItemNature({ nature: "ordinary" })).toBe("普通债权");
    expect(mapClaimItemNature({ nature: "secured" })).toBe("有财产担保债权");
    expect(mapClaimItemNature({ nature: "construction_priority" })).toBe("有财产担保债权");
    expect(mapClaimItemNature({ nature: "employee" })).toBe("劳动债权");
    expect(mapClaimItemNature({ nature: "tax" })).toBe("税款债权");
    expect(mapClaimItemNature({ nature: "subordinated" })).toBe("劣后债权");
    expect(mapClaimItemNature({ nature: "劣后债权" })).toBe("劣后债权");
    expect(mapClaimItemNature({ nature: "other", note: "约定劣后债权" })).toBe("劣后债权");
    expect(mapClaimItemNature({ nature: "other" })).toBe("普通债权");
  });

  test("deriveReviewStatus 按最新 claim_decision 或 portal_stage 判定审查状态", () => {
    expect(deriveReviewStatus(baseRow({ portal_stage: "submitted" }))).toBe("待审查");
    expect(deriveReviewStatus(baseRow({ portal_stage: "accepted" }))).toBe("待审查");
    expect(deriveReviewStatus(baseRow({ portal_stage: "under_review" }))).toBe("审查中");
    expect(deriveReviewStatus(baseRow({ portal_stage: "needs_info" }))).toBe("审查中");

    expect(
      deriveReviewStatus(
        baseRow({
          latest_decision: {
            version: 1,
            confirmed_principal: 1000,
            confirmed_interest: 100,
            confirmed_penalty: 0,
            unconfirmed_amount: 0,
            reason: "全额确认",
            published_at: "2026-06-10T00:00:00Z",
          },
        }),
      ),
    ).toBe("已审定");

    expect(
      deriveReviewStatus(
        baseRow({
          latest_decision: {
            version: 1,
            confirmed_principal: 800,
            confirmed_interest: 0,
            confirmed_penalty: 0,
            unconfirmed_amount: 200,
            reason: "部分确认",
            published_at: "2026-06-10T00:00:00Z",
          },
        }),
      ),
    ).toBe("部分审定");

    expect(
      deriveReviewStatus(
        baseRow({
          latest_decision: {
            version: 1,
            confirmed_principal: 0,
            confirmed_interest: 0,
            confirmed_penalty: 0,
            unconfirmed_amount: 1000,
            reason: "依据不足不予确认",
            published_at: "2026-06-10T00:00:00Z",
          },
        }),
      ),
    ).toBe("不予审定");
  });

  test("allocateDecisionToItemsCents 在分粒度精确分摊总核定额", () => {
    const row = baseRow({
      claim_items: [
        { title: "A", nature: "ordinary", principal: 100, fixed_interest: 0, penalty: 0, priority_claim: null, note: null },
        { title: "B", nature: "ordinary", principal: 100, fixed_interest: 0, penalty: 0, priority_claim: null, note: null },
        { title: "C", nature: "ordinary", principal: 100, fixed_interest: 0, penalty: 0, priority_claim: null, note: null },
      ],
      latest_decision: {
        version: 1,
        confirmed_principal: 100,
        confirmed_interest: 0,
        confirmed_penalty: 0,
        unconfirmed_amount: 200,
        reason: "按三分之一确认",
        published_at: null,
      },
    });
    const alloc = allocateDecisionToItemsCents(row)!;
    expect(alloc.totalConfirmedCents).toBe(10_000);
    expect(alloc.itemCents).toEqual([3334, 3333, 3333]);
    expect(alloc.itemCents.reduce((a, b) => a + b, 0)).toBe(10_000);
  });

  test.each([
    { unconfirmed: 25_000, expected: [40_000_000, 2_500_000] },
    { unconfirmed: 50_000, expected: [40_000_000, 0] },
    { unconfirmed: 60_000, expected: [39_000_000, 0] },
  ])("混合申报不予确认 $unconfirmed 元时优先核减劣后子项", ({ unconfirmed, expected }) => {
    const details = { fixed_interest: null, penalty: null, priority_claim: null, note: null };
    const confirmed = 450_000 - unconfirmed;
    const row = baseRow({
      claim_items: [
        { ...details, title: "货款", nature: "ordinary", principal: 400_000 },
        { ...details, title: "违约金", nature: "subordinated", principal: 50_000 },
      ],
      latest_decision: {
        version: 1, confirmed_principal: confirmed, confirmed_interest: 0, confirmed_penalty: 0,
        unconfirmed_amount: unconfirmed, reason: "部分审定", published_at: null,
      },
    });
    expect(allocateDecisionToItemsCents(row)).toEqual({ totalConfirmedCents: confirmed * 100, itemCents: expected });
  });

  test("劣后项扣至零后，剩余不予确认额按比例分摊给普通与优先项", () => {
    const details = { fixed_interest: 0, penalty: 0, priority_claim: null, note: null };
    const row = baseRow({
      claim_items: [
        { ...details, title: "约定劣后", nature: "other", principal: 100 },
        { ...details, title: "货款", nature: "ordinary", principal: 300 },
        { ...details, title: "担保", nature: "secured", principal: 600 },
      ],
      latest_decision: {
        version: 1, confirmed_principal: 899.99, confirmed_interest: 0, confirmed_penalty: 0,
        unconfirmed_amount: 100.01, reason: "部分审定", published_at: null,
      },
    });
    expect(allocateDecisionToItemsCents(row)?.itemCents).toEqual([0, 30_000, 59_999]);
  });

  test("buildEvidenceNote 汇总分笔说明与附件名称", () => {
    const note = buildEvidenceNote(
      baseRow({
        attachments: [
          { id: "a1", attachment_type: "contract", file_name: "购销合同.pdf", content_type: "application/pdf", byte_size: 100, uploaded_at: null },
          { id: "a2", attachment_type: "invoice", file_name: "发票.jpg", content_type: "image/jpeg", byte_size: 200, uploaded_at: null },
        ],
      }),
      { title: "货款", nature: "ordinary", principal: 100, fixed_interest: null, penalty: null, priority_claim: null, note: "2025年批次" },
    );
    expect(note).toContain("[货款] 2025年批次");
    expect(note).toContain("已上传附件(2)：合同协议：购销合同.pdf；发票/回单：发票.jpg");
  });

  test("buildDistributionClaimsFromReconRows 默认仅纳入已发布结论并按分笔分配", () => {
    const published = baseRow({
      identity_code: "PUB1",
      name: "已审定债权人",
      claim_items: [
        { title: "抵押贷款", nature: "secured", collateral_tag: "抵押物甲", principal: 300, fixed_interest: 0, penalty: 0, priority_claim: null, note: null },
        { title: "货款", nature: "ordinary", principal: 100, fixed_interest: 0, penalty: 0, priority_claim: null, note: null },
      ],
      latest_decision: {
        version: 1,
        confirmed_principal: 400,
        confirmed_interest: 0,
        confirmed_penalty: 0,
        unconfirmed_amount: 0,
        reason: "全额确认",
        published_at: null,
      },
    });
    const unpublished = baseRow({
      identity_code: "UNPUB1",
      name: "未出结论债权人",
      submission_id: "claim_submission:s2",
      declared_principal: 500,
      latest_decision: null,
    });

    expect(buildDistributionClaimsFromReconRows([published, unpublished])).toEqual([
      expect.objectContaining({ creditorName: "已审定债权人", identityCode: "PUB1", claimNature: "有财产担保债权", collateralTag: "抵押物甲", confirmedAmount: 300 }),
      expect.objectContaining({ creditorName: "已审定债权人", identityCode: "PUB1", claimNature: "普通债权", confirmedAmount: 100 }),
    ]);

    expect(buildDistributionClaimsFromReconRows([published, unpublished], { includeUnpublished: true })).toHaveLength(3);
  });

  test("涉诉差额继承分笔清偿顺位，全部未审定的分笔仍可预留", () => {
    const fields = { fixed_interest: null, penalty: null, priority_claim: null, note: null };
    const row = baseRow({
      portal_stage: "litigation_pending",
      claim_items: [
        { ...fields, title: "税款", nature: "tax", principal: 20 },
        { ...fields, title: "货款", nature: "ordinary", principal: 80 },
      ],
      latest_decision: { version: 1, confirmed_principal: 40, confirmed_interest: 0, confirmed_penalty: 0,
        unconfirmed_amount: 60, reason: "部分审定", published_at: null,
        item_decisions: [
          { item_index: 0, title: "税款", nature: "tax", confirmed_principal: 0, confirmed_interest: 0, confirmed_penalty: 0, unconfirmed_amount: 20 },
          { item_index: 1, title: "货款", nature: "ordinary", confirmed_principal: 40, confirmed_interest: 0, confirmed_penalty: 0, unconfirmed_amount: 40 },
        ],
      },
    });
    const claims = buildDistributionClaimsFromReconRows([row]);
    expect(claims).toMatchObject([
      { claimNature: "税款债权", confirmedAmount: 0, unconfirmedAmount: 20 },
      { claimNature: "普通债权", confirmedAmount: 40, unconfirmedAmount: 40 },
    ]);
    const result = calculateClaimsDistribution({ claims, availableEstate: 30, bankruptcyCosts: 0 });
    expect(result.rows.filter((entry) => entry.is_disputed_reserve)).toMatchObject([
      { priority_tier: "第二顺位·税款", allocated_amount: 20 },
      { priority_tier: "第三顺位·普通", allocated_amount: 5 },
    ]);
  });

  test("无 claim_decision 同步不覆盖既有手工 voting_weight；有 decision 排除劣后", async () => {
    const queries: Array<{ sql: string; vars?: Record<string, unknown> }> = [];
    let writeFailure: string | undefined;
    let attempted = 0;
    const conn: Pick<SurrealConn, "query"> = {
      async query<T>(sql: string, vars?: Record<string, unknown>): Promise<T[]> {
        queries.push({ sql, vars });
        if (sql.includes("FROM workbook ")) return [{ id: "workbook:wb1", name: "破产债权管理台账" }] as T[];
        if (sql.includes("FROM sheet")) {
          return [
            {
              id: "sheet:cred",
              workbook: "workbook:wb1",
              label: "债权人",
              table_name: "ent_cred_1",
              column_defs: [
                { key: "creditor_name", field_type: "text" },
                { key: "identity_number", field_type: "text" },
                { key: "voting_weight", field_type: "decimal" },
              ],
            },
            {
              id: "sheet:clm",
              workbook: "workbook:wb1",
              label: "债权申报",
              table_name: "ent_clm_1",
              column_defs: [
                { key: "creditor", field_type: "reference" },
                { key: "declared_amount", field_type: "decimal" },
                { key: "claim_nature", field_type: "single_select" },
                { key: "review_status", field_type: "single_select" },
                { key: "reviewed_amount", field_type: "decimal" },
              ],
            },
          ] as T[];
        }
        if (sql.includes("FROM type::table")) {
          return [{ id: "ent_cred_1:manual1", identity_number: "NO_DECISION", identity_type: "身份证", voting_weight: 888 }] as T[];
        }
        if (sql.startsWith("UPSERT $target")) {
          attempted++;
          if (writeFailure && attempted === 2) throw { code: writeFailure };
          return [{ id: vars?.target }] as T[];
        }
        return [] as T[];
      },
    };

    const rowNoDecision = baseRow({
      identity_code: "NO_DECISION",
      name: "保留权重债权人",
      subject_type: "person",
      submission_id: null,
      latest_decision: null,
    });
    const rowWithSubordinated = baseRow({
      identity_code: "SUB_MIX",
      name: "含劣后债权人",
      submission_id: "claim_submission:sub",
      claim_items: [
        { title: "货款", nature: "ordinary", principal: 300, fixed_interest: 0, penalty: 0, priority_claim: null, note: null },
        { title: "劣后违约金", nature: "other", principal: 0, fixed_interest: 0, penalty: 100, priority_claim: null, note: "劣后" },
      ],
      latest_decision: {
        version: 1,
        confirmed_principal: 300,
        confirmed_interest: 0,
        confirmed_penalty: 100,
        unconfirmed_amount: 0,
        reason: "确认",
        published_at: null,
      },
    });

    const result = await syncClaimsToMultidimSheets(conn, { rows: [rowNoDecision, rowWithSubordinated] });
    expect(result.syncedCreditors).toBe(2);
    expect(result.syncedClaims).toBe(2);

    const upserts = queries.filter((q) => q.sql.startsWith("UPSERT $target"));
    expect(upserts).toHaveLength(4);
    expect((upserts[0]!.vars!.data as Record<string, unknown>).voting_weight).toBeUndefined();
    expect(String(upserts[0]!.vars!.target)).toBe("ent_cred_1:manual1");
    expect((upserts[1]!.vars!.data as Record<string, unknown>).voting_weight).toBe(300);
    for (const code of ["workbook-write-archived", "workbook-write-unconfirmed"]) {
      attempted = 0;
      writeFailure = code;
      await expect(syncClaimsToMultidimSheets(conn, { rows: [rowNoDecision, rowWithSubordinated] })).rejects.toMatchObject({
        issue: { code: code.endsWith("archived") ? "workbook-archived" : "unconfirmed", savedRows: 1 },
      });
      expect(attempted).toBe(2);
    }
  });

  test("配额预检命中表/字段上限时提前阻断并给出中文缺口提示", async () => {
    const conn: Pick<SurrealConn, "query"> = {
      async query<T>(): Promise<T[]> {
        return [] as T[];
      },
    };
    const fullQuotaView = {
      resources: [
        {
          key: "table",
          resource: "table",
          label: "实体数据表数",
          selector: { kind: "regex", pattern: "^ent_", description: "ent_*" },
          usage: { kind: "finite", used: 3, limit: 3, remaining: 0 },
        },
        {
          key: "field",
          resource: "field",
          label: "每张实体表字段数",
          selector: { kind: "regex", pattern: "^ent_", description: "ent_*" },
          usage: { kind: "finite", used: 0, limit: 11, remaining: 11 },
        },
        {
          key: "record",
          resource: "record",
          label: "每张实体表记录数",
          selector: { kind: "regex", pattern: "^ent_", description: "ent_*" },
          usage: { kind: "finite", used: 0, limit: 1000, remaining: 1000 },
        },
      ],
    } as unknown as QuotaApiWorkspaceView;

    const dist = calculateClaimsDistribution({
      availableEstate: 1000,
      bankruptcyCosts: 0,
      securedCollateralValue: 0,
      claims: [{ creditorName: "甲", identityCode: "ID0001", claimNature: "普通债权", confirmedAmount: 1000 }],
    });

    await expect(
      writeDistributionSheet(conn, dist, {
        getWorkspaceQuotaView: async () => fullQuotaView,
      }),
    ).rejects.toThrow("当前套餐容量不足");
    expect(DISTRIBUTION_SHEET_COLUMNS).toHaveLength(8);
  });
});
