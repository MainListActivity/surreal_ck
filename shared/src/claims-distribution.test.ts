import { describe, expect, test } from "bun:test";
import {
  allocateProRataCents,
  calculateClaimsDistribution,
  DISTRIBUTION_SHEET_COLUMNS,
  maskIdentityHint,
  normalizeClaimNatureLabel,
  toCents,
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
    expect(maskIdentityHint("  123 ")).toBe("尾号 123");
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
      bankruptcyCosts: 100_000, // 扣除后一般财产剩 900,000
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
      generalPoolForCreditors: 900_000,
      securedCollateralValue: 500_000,
      securedPoolUsed: 400_000,
      securedCollateralSurplus: 100_000,
      remainingGeneralEstate: 0,
      totalConfirmed: 1_850_000,
      totalAllocated: 1_300_000, // 400k 担保 + 900k 一般财产
      totalUnpaid: 550_000,
    });

    const byTier = Object.fromEntries(result.tierSummaries.map((s) => [s.priority_tier, s]));
    expect(byTier["担保优先"]).toMatchObject({ count: 1, confirmed_amount: 400_000, payout_rate_pct: 100, allocated_amount: 400_000, unpaid_amount: 0 });
    expect(byTier["第一顺位·职工"]).toMatchObject({ count: 1, confirmed_amount: 200_000, payout_rate_pct: 100, allocated_amount: 200_000, unpaid_amount: 0 });
    expect(byTier["第二顺位·税款"]).toMatchObject({ count: 1, confirmed_amount: 300_000, payout_rate_pct: 100, allocated_amount: 300_000, unpaid_amount: 0 });
    expect(byTier["第三顺位·普通"]).toMatchObject({ count: 2, confirmed_amount: 800_000, payout_rate_pct: 50, allocated_amount: 400_000, unpaid_amount: 400_000 });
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
