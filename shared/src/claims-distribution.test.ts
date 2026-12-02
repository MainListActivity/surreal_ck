import { describe, expect, test } from "bun:test";
import {
  allocateProRataCents,
  calculateAdministratorRemuneration,
  calculateClaimsDistribution,
  calculateSupplementalDistribution,
  DISTRIBUTION_SHEET_COLUMNS,
  maskIdentityHint,
  normalizeClaimNatureLabel,
  toCents,
  type SupplementalDistributionClaim,
} from "./claims-distribution";

describe("破产财产分配测算 · 辅助函数", () => {
  test("《破产财产分配测算》列定义严格为 8 个业务列且类型符合 AI 聚合契约", () => {
    expect(DISTRIBUTION_SHEET_COLUMNS).toHaveLength(8);
    expect(DISTRIBUTION_SHEET_COLUMNS.map((c) => [c.key, c.fieldType])).toEqual([
      ["creditor_name", "text"],
      ["identity_hint", "text"],
      ["priority_tier", "single_select"],
      ["confirmed_amount", "decimal"],
      ["payout_rate_pct", "decimal"],
      ["allocated_amount", "decimal"],
      ["unpaid_amount", "decimal"],
      ["note", "text"],
    ]);
  });

  test("maskIdentityHint 仅暴露后 4 位尾号，绝不泄露完整证件号", () => {
    expect(maskIdentityHint("91320100MA01HC001X")).toBe("尾号 001X");
    expect(maskIdentityHint("320102198805120018")).toBe("尾号 0018");
    expect(maskIdentityHint("  123 ")).toBe("尾号 23");
    expect(maskIdentityHint("")).toBe("尾号 —");
  });

  test("normalizeClaimNatureLabel 映射枚举与中文别名", () => {
    expect(normalizeClaimNatureLabel("secured")).toBe("有财产担保债权");
    expect(normalizeClaimNatureLabel("construction_priority")).toBe("有财产担保债权");
    expect(normalizeClaimNatureLabel("employee")).toBe("劳动债权");
    expect(normalizeClaimNatureLabel("职工债权")).toBe("劳动债权");
    expect(normalizeClaimNatureLabel("tax")).toBe("税款债权");
    expect(normalizeClaimNatureLabel("税收债权")).toBe("税款债权");
    expect(normalizeClaimNatureLabel("ordinary")).toBe("普通债权");
    expect(normalizeClaimNatureLabel("劣后债权")).toBe("劣后债权");
    expect(normalizeClaimNatureLabel("subordinated")).toBe("劣后债权");
    expect(normalizeClaimNatureLabel("__proto__")).toBe("普通债权");
  });

  test("最大余额法 allocateProRataCents 在 1 分粒度精确配平且无大数溢出", () => {
    // 100 分均分给 3 个等权债权人：34 + 33 + 33 = 100
    expect(allocateProRataCents(100, [100, 100, 100])).toEqual([34, 33, 33]);
    // 不均等余数：1000 分按 [1000, 2000, 3000] 比例分配 -> 1/6, 2/6, 3/6 -> 167, 333, 500
    const res = allocateProRataCents(1000, [1000, 2000, 3000]);
    expect(res).toEqual([167, 333, 500]);
    expect(res.reduce((a, b) => a + b, 0)).toBe(1000);

    // 超大额（10 亿元 = 10^11 分，乘积达 10^22，超出 JS Number.MAX_SAFE_INTEGER）
    const big = allocateProRataCents(10_000_000_000, [3_000_000_000, 7_000_000_000, 10_000_000_000]);
    expect(big.reduce((a, b) => a + b, 0)).toBe(10_000_000_000);
    expect(big).toEqual([1_500_000_000, 3_500_000_000, 5_000_000_000]);
  });
});

describe("calculateClaimsDistribution · 法定清偿顺位与分平衡", () => {
  test("完整法定顺位：担保优先（足额）-> 破产费用 -> 职工 -> 税款 -> 普通（按比例）-> 劣后（0）", () => {
    const result = calculateClaimsDistribution({
      availableEstate: 1_000_000,
      bankruptcyCosts: 100_000, // 担保溢价回流，扣除费用后一般财产剩 1,000,000
      securedCollateralValue: 500_000,
      claims: [
        { creditorName: "银行A", identityCode: "91320100BANK0001", claimNature: "有财产担保债权", confirmedAmount: 400_000 },
        { creditorName: "员工张", identityCode: "320102199001011234", claimNature: "劳动债权", confirmedAmount: 200_000 },
        { creditorName: "税务局", identityCode: "11320100TAX00002", claimNature: "税款债权", confirmedAmount: 300_000 },
        { creditorName: "供应商甲", identityCode: "91320100SUPP0003", claimNature: "普通债权", confirmedAmount: 400_000 },
        { creditorName: "供应商乙", identityCode: "91320100SUPP0004", claimNature: "普通债权", confirmedAmount: 400_000 },
        { creditorName: "关联方丙", identityCode: "91320100SUB00005", claimNature: "劣后债权", confirmedAmount: 150_000 },
      ],
    });

    expect(result.totals).toEqual({
      availableEstate: 1_000_000,
      bankruptcyCosts: 100_000,
      paidBankruptcyCosts: 100_000,
      unpaidBankruptcyCosts: 0,
      generalPoolForCreditors: 1_000_000,
      securedCollateralValue: 500_000,
      securedPoolUsed: 400_000,
      securedCollateralSurplus: 100_000,
      unmatchedSecuredCollateral: 0,
      unconfirmed: 0,
      disputedReserve: 0,
      remainingGeneralEstate: 0,
      totalConfirmed: 1_850_000,
      totalAllocated: 1_400_000, // 400k 担保 + 1,000k 一般财产
      totalUnpaid: 450_000,
    });

    const byTier = Object.fromEntries(result.tierSummaries.map((s) => [s.priority_tier, s]));
    expect(byTier["担保优先"]).toMatchObject({ count: 1, confirmed_amount: 400_000, payout_rate_pct: 100, allocated_amount: 400_000, unpaid_amount: 0 });
    expect(byTier["第一顺位·职工"]).toMatchObject({ count: 1, confirmed_amount: 200_000, payout_rate_pct: 100, allocated_amount: 200_000, unpaid_amount: 0 });
    expect(byTier["第二顺位·税款"]).toMatchObject({ count: 1, confirmed_amount: 300_000, payout_rate_pct: 100, allocated_amount: 300_000, unpaid_amount: 0 });
    expect(byTier["第三顺位·普通"]).toMatchObject({ count: 2, confirmed_amount: 800_000, payout_rate_pct: 62.5, allocated_amount: 500_000, unpaid_amount: 300_000 });
    expect(byTier["劣后不予分配"]).toMatchObject({ count: 1, confirmed_amount: 150_000, payout_rate_pct: 0, allocated_amount: 0, unpaid_amount: 150_000 });

    // 脱敏校验：绝不出现完整证件号
    const serialized = JSON.stringify(result.rows);
    expect(serialized).not.toContain("91320100BANK0001");
    expect(serialized).not.toContain("320102199001011234");
    expect(serialized).toContain("尾号 0001");
    expect(serialized).toContain("尾号 1234");
  });

  test("担保物变现不足时，未获优先受偿的差额自动拆出转入第三顺位·普通参与分配", () => {
    const result = calculateClaimsDistribution({
      availableEstate: 300_000,
      bankruptcyCosts: 50_000, // 一般池剩余 250,000
      securedCollateralValue: 600_000,
      claims: [
        { creditorName: "华辰建设", identityCode: "91320100HC001X", claimNature: "有财产担保债权", confirmedAmount: 1_000_000 },
        { creditorName: "普通债权人", identityCode: "91320100PT002Y", claimNature: "普通债权", confirmedAmount: 600_000 },
      ],
    });

    // 担保池 600k 清偿华辰 600k，差额 400k 转入第三顺位·普通；普通总债权 = 400k + 600k = 1,000k，可分 250k -> 25%
    const securedRow = result.rows.find((r) => r.priority_tier === "担保优先");
    expect(securedRow).toMatchObject({
      creditor_name: "华辰建设",
      identity_hint: "尾号 001X",
      confirmed_amount: 600_000,
      allocated_amount: 600_000,
      unpaid_amount: 0,
      payout_rate_pct: 100,
    });

    expect(securedRow?.original_secured_payout_rate_pct).toBe(60);
    expect(securedRow?.note).toContain("占原担保债权清偿率 60.00%");

    const hcOrdinary = result.rows.find((r) => r.priority_tier === "第三顺位·普通" && r.creditor_name === "华辰建设");
    expect(hcOrdinary).toMatchObject({
      confirmed_amount: 400_000,
      allocated_amount: 100_000,
      unpaid_amount: 300_000,
      payout_rate_pct: 25,
    });
    expect(hcOrdinary?.note).toContain("担保物变现不足转普通债权");

    const ptOrdinary = result.rows.find((r) => r.priority_tier === "第三顺位·普通" && r.creditor_name === "普通债权人");
    expect(ptOrdinary).toMatchObject({
      confirmed_amount: 600_000,
      allocated_amount: 150_000,
      unpaid_amount: 450_000,
      payout_rate_pct: 25,
    });

    // 总确认 = 1,600,000（无重复计算），总分配 = 600,000 + 250,000 = 850,000
    expect(result.totals.totalConfirmed).toBe(1_600_000);
    expect(result.totals.totalAllocated).toBe(850_000);
    expect(result.totals.totalUnpaid).toBe(750_000);
  });

  test("担保物变现额为 0 时，担保债权全部转入第三顺位·普通", () => {
    const result = calculateClaimsDistribution({
      availableEstate: 100_000,
      bankruptcyCosts: 0,
      securedCollateralValue: 0,
      claims: [
        { creditorName: "甲", identityCode: "ID0001", claimNature: "有财产担保债权", confirmedAmount: 100_000 },
        { creditorName: "乙", identityCode: "ID0002", claimNature: "普通债权", confirmedAmount: 100_000 },
      ],
    });
    expect(result.rows.filter((r) => r.priority_tier === "担保优先")).toHaveLength(0);
    expect(result.rows.filter((r) => r.priority_tier === "第三顺位·普通")).toHaveLength(2);
    expect(result.rows.every((r) => r.allocated_amount === 50_000)).toBe(true);
    expect(result.rows.find((r) => r.creditor_name === "甲")?.note).toContain("担保物变现不足转普通债权");
  });

  test("同一顺位奇异除数下（如 3 人按 1/3 分配 100.00 元），分平衡无 0.01 尾差", () => {
    const result = calculateClaimsDistribution({
      availableEstate: 100,
      bankruptcyCosts: 0,
      securedCollateralValue: 0,
      claims: [
        { creditorName: "A", identityCode: "C001", claimNature: "普通债权", confirmedAmount: 100 },
        { creditorName: "B", identityCode: "C002", claimNature: "普通债权", confirmedAmount: 100 },
        { creditorName: "C", identityCode: "C003", claimNature: "普通债权", confirmedAmount: 100 },
      ],
    });
    const sumCents = result.rows.reduce((sum, r) => sum + toCents(r.allocated_amount), 0);
    expect(sumCents).toBe(10_000);
    expect(result.rows.map((r) => r.allocated_amount).sort((a, b) => b - a)).toEqual([33.34, 33.33, 33.33]);
    for (const row of result.rows) {
      expect(toCents(row.allocated_amount) + toCents(row.unpaid_amount)).toBe(toCents(row.confirmed_amount));
    }
  });

  test("一般财产不足破产费用时，所有一般顺位分配 0 且记录未付破产费用", () => {
    const result = calculateClaimsDistribution({
      availableEstate: 30_000,
      bankruptcyCosts: 50_000,
      securedCollateralValue: 0,
      claims: [
        { creditorName: "职工", identityCode: "E0001", claimNature: "劳动债权", confirmedAmount: 100_000 },
      ],
    });
    expect(result.totals.paidBankruptcyCosts).toBe(30_000);
    expect(result.totals.unpaidBankruptcyCosts).toBe(20_000);
    expect(result.totals.generalPoolForCreditors).toBe(0);
    expect(result.rows[0]?.allocated_amount).toBe(0);
    expect(result.rows[0]?.unpaid_amount).toBe(100_000);
  });

  test("同债权人同顺位多笔债权（含普通+担保差额转入）自动聚合为一行", () => {
    const result = calculateClaimsDistribution({
      availableEstate: 500_000,
      bankruptcyCosts: 0,
      securedCollateralValue: 100_000,
      claims: [
        { creditorName: "华辰建设", identityCode: "91320100HC001X", claimNature: "有财产担保债权", confirmedAmount: 300_000 },
        { creditorName: "华辰建设", identityCode: "91320100HC001X", claimNature: "普通债权", confirmedAmount: 200_000 },
      ],
    });
    // 担保 100k 受偿 100k；剩余 200k 担保差额 + 200k 普通 = 400k 在第三顺位聚合为一行
    expect(result.rows).toHaveLength(2);
    const ord = result.rows.find((r) => r.priority_tier === "第三顺位·普通");
    expect(ord?.confirmed_amount).toBe(400_000);
    expect(ord?.allocated_amount).toBe(400_000);
    expect(ord?.note).toContain("担保物变现不足转普通债权");
    expect(result.totals.remainingGeneralEstate).toBe(100_000);
  });

  test("负数或非有限数字输入抛出友好中文错误", () => {
    expect(() =>
      calculateClaimsDistribution({
        availableEstate: -1,
        bankruptcyCosts: 0,
        securedCollateralValue: 0,
        claims: [],
      }),
    ).toThrow("非负有限数字");
  });
});


test("管理人报酬在七档边界连续，担保报酬按第 2 条限额的十分之一另算", () => {
  const boundaries = [
    [0, 0], [1_000_000, 120_000], [5_000_000, 520_000], [10_000_000, 920_000],
    [50_000_000, 3_320_000], [100_000_000, 4_820_000], [500_000_000, 8_820_000], [600_000_000, 9_320_000],
  ] as const;
  for (const [value, maximum] of boundaries) {
    const result = calculateAdministratorRemuneration(value, { securedRealizationValue: value });
    expect(result.maximum).toBe(maximum);
    expect(result.securedMaximum).toBe(maximum / 10);
  }
  const scenario = calculateAdministratorRemuneration(600_000_000, {
    rates: "scenario", securedRealizationValue: 600_000_000,
  });
  expect(scenario.bands.map(({ ratePct }) => ratePct)).toEqual([12, 10, 8, 6, 3, 2, 1]);
  expect(scenario.maximum).toBe(13_820_000);
  expect(scenario.securedMaximum).toBe(932_000);
  expect(calculateAdministratorRemuneration(1_000_000.11).maximum).toBe(120_000.01);
  expect(() => calculateAdministratorRemuneration(Infinity)).toThrow();
});

test("逐笔担保优先按标签，再按名册或申报识别信息匹配，溢价与不足分别处理", () => {
  const result = calculateClaimsDistribution({
    bankruptcyCosts: 10,
    assets: [
      { collateralTag: "房产甲", realizedNetValue: 130, status: "realized" },
      { collateralTag: "设备乙", realizedNetValue: 60, status: "realized" },
      { realizedNetValue: 80, status: "realized" },
      { collateralTag: "待核对", realizedNetValue: 70, status: "realized" },
      { collateralTag: "设备乙", realizedNetValue: 900, status: "auctioning" },
    ],
    securedPools: [{ identityCode: "FIXTURE THIRD", realizedNetValue: 40 }],
    claims: [
      { creditorName: "乙", identityCode: "fixture second", claimNature: "secured", collateralTag: "设备乙", confirmedAmount: 150 },
      { creditorName: "甲", identityCode: "fixture first", claimNature: "secured", collateralTag: "房产甲", confirmedAmount: 100 },
      { creditorName: "丙", identityCode: "fixture third", claimNature: "secured", confirmedAmount: 50 },
      { creditorName: "职工", identityCode: "", claimNature: "employee", confirmedAmount: 20 },
      { creditorName: "供应商", identityCode: "", claimNature: "ordinary", confirmedAmount: 40 },
    ],
  });
  expect(result.totals).toMatchObject({
    securedCollateralValue: 300,
    securedPoolUsed: 200,
    securedCollateralSurplus: 30,
    unmatchedSecuredCollateral: 70,
    generalPoolForCreditors: 100,
    totalAllocated: 300,
  });
  expect(result.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ creditor_name: "乙", priority_tier: "担保优先", original_secured_payout_rate_pct: 40, allocated_amount: 60 }),
    expect.objectContaining({ creditor_name: "乙", priority_tier: "第三顺位·普通", confirmed_amount: 90, allocated_amount: 51.43 }),
    expect.objectContaining({ creditor_name: "丙", priority_tier: "担保优先", original_secured_payout_rate_pct: 80, allocated_amount: 40 }),
    expect.objectContaining({ creditor_name: "职工", priority_tier: "第一顺位·职工", allocated_amount: 20 }),
  ]));
});

test("争议债权全额进入分母且分项提存，账户缺失与不予确认分别处理", () => {
  const ordinary = { creditorName: "测试债权人", identityCode: "fixture party", claimNature: "ordinary", confirmedAmount: 100 };
  const result = calculateClaimsDistribution({
    availableEstate: 200, bankruptcyCosts: 0, reserveDisputedLitigation: false,
    payoutRosterIds: new Set(["creditor_roster:payee"]),
    claims: [
      { ...ordinary, rosterId: "creditor_roster:payee", submissionId: "claim_submission:a", portalStage: "objected", unconfirmedAmount: 75 },
      { ...ordinary, rosterId: "creditor_roster:payee", submissionId: "claim_submission:b", portalStage: "final" },
      { ...ordinary, creditorName: "诉讼未决", identityCode: "fixture litigation", portalStage: "litigation_pending" },
      { ...ordinary, creditorName: "无账户", identityCode: "fixture other" },
      { ...ordinary, creditorName: "劣后", claimNature: "subordinated" },
      { ...ordinary, creditorName: "不予确认", confirmedAmount: 0, unconfirmedAmount: 120 },
    ],
  });
  expect(result.rows.map((row) => row.disposition).sort()).toEqual(
    ["escrow_litigation", "escrow_litigation", "escrow_unclaimed", "payable", "subordinated_zero"],
  );
  expect(result.rows.filter((row) => row.allocated_amount === 50)).toHaveLength(4);
  expect(result.rows.find((row) => row.disposition === "payable")?.submission_ids).toEqual(["claim_submission:b"]);
  expect(result.rows.find((row) => row.disposition === "subordinated_zero")?.note).toContain("已确认劣后债权");
  expect(result.totals).toMatchObject({ unconfirmed: 195, totalConfirmed: 500, totalAllocated: 200 });
});

test("第119条默认将争议差额单列，已审定金额与无审定部分按同顺位参与试算", () => {
  const result = calculateClaimsDistribution({
    availableEstate: 100.01,
    bankruptcyCosts: 0,
    claims: [
      { creditorName: "部分审定", identityCode: "PART", claimNature: "ordinary", confirmedAmount: 50, unconfirmedAmount: 50,
        portalStage: "litigation_pending", submissionId: "claim_submission:part" },
      { creditorName: "全额争议", identityCode: "OPEN", confirmedAmount: 0, unconfirmedAmount: 50, portalStage: "objected" },
      { creditorName: "无异议", identityCode: "FINAL", claimNature: "ordinary", confirmedAmount: 50, unconfirmedAmount: 50, portalStage: "final" },
    ],
  });
  expect(result.rows.map((row) => [row.creditor_name, row.confirmed_amount, row.allocated_amount, row.is_disputed_reserve]))
    .toEqual(expect.arrayContaining([
      ["部分审定", 50, 25.01, undefined], ["部分审定", 50, 25, true], ["全额争议", 50, 25, true], ["无异议", 50, 25, undefined],
    ]));
  for (const row of result.rows.filter((entry) => entry.is_disputed_reserve)) {
    expect(row).toMatchObject({ disposition: "escrow_litigation", priority_tier: "第三顺位·普通" });
    expect(row.note).toContain("第119条涉诉未决争议差额预留提存");
  }
  expect(result.totals).toMatchObject({ disputedReserve: 100, unconfirmed: 150, totalConfirmed: 200, totalAllocated: 100.01 });
});

test("追加资金精确分配到分，先补足职工与税款，再按普通债权未偿额分配", () => {
  const claim: SupplementalDistributionClaim = {
    identityHint: "尾号 —", creditorName: "普通", submissionIds: [], priorityTier: "第三顺位·普通", unpaidAmount: 1, canPay: true,
  };
  const result = calculateSupplementalDistribution(2.01, [
    { ...claim, originalItemId: "ordinary1" },
    { ...claim, originalItemId: "ordinary2", canPay: false },
    { ...claim, originalItemId: "worker", priorityTier: "第一顺位·职工", unpaidAmount: 0.49 },
    { ...claim, originalItemId: "tax", priorityTier: "第二顺位·税款", unpaidAmount: 0.51 },
    { ...claim, originalItemId: "forfeited", priorityTier: "第一顺位·职工", forfeited: true, isDisputedReserve: true },
    { ...claim, originalItemId: "secured", priorityTier: "担保优先" },
  ]);
  expect(result.rows.map((row) => [row.originalItemId, row.allocated_amount, row.disposition])).toEqual([
    ["worker", 0.49, "payable"], ["tax", 0.51, "payable"], ["ordinary1", 0.51, "payable"], ["ordinary2", 0.5, "escrow_unclaimed"],
  ]);
  expect(result).toMatchObject({ allocatedAmount: 2.01, remainingPool: 0 });
  expect(calculateSupplementalDistribution(5.01, [claim])).toMatchObject({ allocatedAmount: 1, remainingPool: 4.01 });
});

test("同笔败诉预留的担保差额及普通部分同时排除，已审定部分继续参加追加分配", () => {
  const claim = {
    creditorName: "部分审定", identityHint: "尾号 5012", submissionIds: ["claim_submission:part"], unpaidAmount: 10, canPay: true,
  };
  const { rows } = calculateSupplementalDistribution(15, [
    { ...claim, priorityTier: "担保优先", isDisputedReserve: true, forfeited: true },
    { ...claim, priorityTier: "第三顺位·普通", isDisputedReserve: true },
    { ...claim, priorityTier: "第三顺位·普通" },
  ]);
  expect(rows).toEqual([expect.objectContaining({ allocated_amount: 10, disposition: "payable" })]);
  expect(rows[0]?.is_disputed_reserve).toBeUndefined();
});
