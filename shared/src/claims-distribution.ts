import type { GridColumnDef } from "./dto/editor";

export const DISTRIBUTION_PRIORITY_TIERS = [
  "担保优先",
  "第一顺位·职工",
  "第二顺位·税款",
  "第三顺位·普通",
  "劣后不予分配",
] as const;

export type DistributionPriorityTier = (typeof DISTRIBUTION_PRIORITY_TIERS)[number];

export const DISTRIBUTION_CLAIM_NATURES = [
  "普通债权",
  "有财产担保债权",
  "劳动债权",
  "税款债权",
  "劣后债权",
] as const;

export type DistributionClaimNature = (typeof DISTRIBUTION_CLAIM_NATURES)[number];

export const DISTRIBUTION_SHEET_LABEL = "《破产财产分配测算》";

/** 严格控制在 8 个业务列（加 created_at / updated_at 共 10 个物理字段，兼容 11/14 字段配额）。 */
export const DISTRIBUTION_SHEET_COLUMNS: GridColumnDef[] = [
  { key: "creditor_name", label: "债权人名称", fieldType: "text", required: true },
  { key: "identity_hint", label: "身份尾号", fieldType: "text", required: true },
  {
    key: "priority_tier",
    label: "清偿顺位",
    fieldType: "single_select",
    required: true,
    options: [...DISTRIBUTION_PRIORITY_TIERS],
  },
  {
    key: "confirmed_amount",
    label: "确认金额",
    fieldType: "decimal",
    required: true,
    constraints: { min: 0 },
  },
  {
    key: "payout_rate_pct",
    label: "清偿率%",
    fieldType: "decimal",
    required: true,
    constraints: { min: 0, max: 100 },
  },
  {
    key: "allocated_amount",
    label: "实发金额",
    fieldType: "decimal",
    required: true,
    constraints: { min: 0 },
  },
  {
    key: "unpaid_amount",
    label: "未偿余额",
    fieldType: "decimal",
    required: true,
    constraints: { min: 0 },
  },
  { key: "note", label: "测算说明", fieldType: "text", required: false },
];

export type DistributionClaimInput = {
  creditorName: string;
  identityCode: string;
  claimNature: string;
  confirmedAmount: number;
};

export type ClaimsDistributionInput = {
  /** 一般破产财产总额（不含特定担保物变现专款）。 */
  availableEstate: number;
  /** 破产费用与共益债务（从一般破产财产最先全额扣除）。 */
  bankruptcyCosts: number;
  /** 特定担保财产变现额（优先清偿有财产担保债权；不足部分转入第三顺位·普通）。 */
  securedCollateralValue: number;
  claims: readonly DistributionClaimInput[];
};

export type DistributionRow = {
  creditor_name: string;
  identity_hint: string;
  priority_tier: DistributionPriorityTier;
  confirmed_amount: number;
  payout_rate_pct: number;
  allocated_amount: number;
  unpaid_amount: number;
  note: string;
};

export type DistributionTierSummary = {
  priority_tier: DistributionPriorityTier;
  count: number;
  confirmed_amount: number;
  payout_rate_pct: number;
  allocated_amount: number;
  unpaid_amount: number;
};

export type ClaimsDistributionResult = {
  rows: DistributionRow[];
  tierSummaries: DistributionTierSummary[];
  totals: {
    availableEstate: number;
    bankruptcyCosts: number;
    paidBankruptcyCosts: number;
    unpaidBankruptcyCosts: number;
    generalPoolForCreditors: number;
    securedCollateralValue: number;
    securedPoolUsed: number;
    securedCollateralSurplus: number;
    remainingGeneralEstate: number;
    totalConfirmed: number;
    totalAllocated: number;
    totalUnpaid: number;
  };
};

const TIER_ORDER = new Map<DistributionPriorityTier, number>(
  DISTRIBUTION_PRIORITY_TIERS.map((tier, index) => [tier, index]),
);

const NATURE_ALIASES: Record<string, DistributionClaimNature> = {
  普通债权: "普通债权",
  ordinary: "普通债权",
  other: "普通债权",
  有财产担保债权: "有财产担保债权",
  secured: "有财产担保债权",
  construction_priority: "有财产担保债权",
  建设工程价款优先受偿权: "有财产担保债权",
  劳动债权: "劳动债权",
  职工债权: "劳动债权",
  employee: "劳动债权",
  税款债权: "税款债权",
  税收债权: "税款债权",
  tax: "税款债权",
  劣后债权: "劣后债权",
  subordinated: "劣后债权",
};

/** 转为整数分（cent），避免二进制浮点累积误差。 */
export function toCents(amount: number, fieldLabel = "金额"): number {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
    throw new Error(`${fieldLabel}必须为非负有限数字`);
  }
  return Math.round(amount * 100 + 1e-9);
}

/** 整数分转元（保留两位小数）。 */
export function centsToYuan(cents: number): number {
  return Math.round(cents) / 100;
}

/** 脱敏证件尾号：仅暴露后 4 位「尾号 XXXX」，严禁写入完整证件号。 */
export function maskIdentityHint(identityCode: string): string {
  const cleaned = identityCode.trim();
  if (!cleaned) return "尾号 —";
  return `尾号 ${cleaned.slice(-4)}`;
}

/** 将各类债权性质标识归一化为五类法定性质之一。 */
export function normalizeClaimNatureLabel(nature: string): DistributionClaimNature {
  const trimmed = nature.trim();
  return Object.hasOwn(NATURE_ALIASES, trimmed) ? NATURE_ALIASES[trimmed]! : "普通债权";
}

/**
 * 最大余额法（Hamilton method）在整数分下按权重精确分配资金：
 * 1) 保证所有项分配分之和严格等于 min(poolCents, sum(weightsCents))；
 * 2) 任意单项分配分不超过其自身权重（confirmedCents）；
 * 3) 使用 BigInt 计算分子，防止大额债权相乘溢出 JS 安全整数范围。
 */
export function allocateProRataCents(
  poolCents: number,
  weightsCents: readonly number[],
): number[] {
  const n = weightsCents.length;
  if (n === 0) return [];
  const totalWeight = weightsCents.reduce((sum, w) => sum + (w > 0 ? w : 0), 0);
  if (poolCents <= 0 || totalWeight <= 0) {
    return Array.from<number>({ length: n }).fill(0);
  }
  if (poolCents >= totalWeight) {
    return weightsCents.map((w) => (w > 0 ? w : 0));
  }

  const bigPool = BigInt(poolCents);
  const bigTotal = BigInt(totalWeight);
  const allocated = Array.from<number>({ length: n }).fill(0);
  const remainders: Array<{ index: number; rem: bigint; weight: number }> = [];
  let assigned = 0;

  for (let i = 0; i < n; i += 1) {
    const weight = weightsCents[i]!;
    if (weight <= 0) continue;
    const numerator = bigPool * BigInt(weight);
    const base = Number(numerator / bigTotal);
    const rem = numerator % bigTotal;
    allocated[i] = base;
    assigned += base;
    remainders.push({ index: i, rem, weight });
  }

  const deficit = poolCents - assigned;
  if (deficit > 0) {
    remainders.sort((a, b) => {
      if (a.rem !== b.rem) return b.rem > a.rem ? 1 : -1;
      if (a.weight !== b.weight) return b.weight - a.weight;
      return a.index - b.index;
    });
    for (let i = 0; i < deficit && i < remainders.length; i += 1) {
      allocated[remainders[i]!.index]! += 1;
    }
  }

  return allocated;
}

function pctFromCents(allocatedCents: number, confirmedCents: number): number {
  if (confirmedCents <= 0 || allocatedCents <= 0) return 0;
  return Math.round(((allocatedCents * 10000) / confirmedCents) + 1e-9) / 100;
}

type InternalItem = {
  groupKey: string;
  creditorName: string;
  identityHint: string;
  confirmedCents: number;
  notes: Set<string>;
};

function pushGroupedItem(
  map: Map<string, InternalItem>,
  entry: {
    groupKey: string;
    creditorName: string;
    identityHint: string;
    confirmedCents: number;
    note?: string;
  },
): void {
  if (entry.confirmedCents <= 0) return;
  const existing = map.get(entry.groupKey);
  if (existing) {
    existing.confirmedCents += entry.confirmedCents;
    if (entry.note) existing.notes.add(entry.note);
    return;
  }
  const notes = new Set<string>();
  if (entry.note) notes.add(entry.note);
  map.set(entry.groupKey, {
    groupKey: entry.groupKey,
    creditorName: entry.creditorName,
    identityHint: entry.identityHint,
    confirmedCents: entry.confirmedCents,
    notes,
  });
}

function distributeTierRows(
  tier: DistributionPriorityTier,
  items: readonly InternalItem[],
  poolCents: number,
  defaultNote: string,
): {
  rows: DistributionRow[];
  allocatedTotalCents: number;
  confirmedTotalCents: number;
} {
  const confirmedTotalCents = items.reduce((sum, item) => sum + item.confirmedCents, 0);
  const weights = items.map((item) => item.confirmedCents);
  const allocations = allocateProRataCents(poolCents, weights);
  let allocatedTotalCents = 0;

  const rows: DistributionRow[] = items.map((item, idx) => {
    const allocatedCents = allocations[idx]!;
    const unpaidCents = item.confirmedCents - allocatedCents;
    allocatedTotalCents += allocatedCents;
    const note = item.notes.size > 0 ? [...item.notes].join("；") : defaultNote;
    return {
      creditor_name: item.creditorName,
      identity_hint: item.identityHint,
      priority_tier: tier,
      confirmed_amount: centsToYuan(item.confirmedCents),
      payout_rate_pct: pctFromCents(allocatedCents, item.confirmedCents),
      allocated_amount: centsToYuan(allocatedCents),
      unpaid_amount: centsToYuan(unpaidCents),
      note,
    };
  });

  return { rows, allocatedTotalCents, confirmedTotalCents };
}

/**
 * 依据《企业破产法》第 109、113 条计算破产财产分配方案：
 * 1) 特定担保财产变现额优先清偿「有财产担保债权」，未受偿差额转入「第三顺位·普通」；
 * 2) 一般破产财产先扣减「破产费用与共益债务」；
 * 3) 依次按「第一顺位·职工」->「第二顺位·税款」->「第三顺位·普通」比例分配；
 * 4) 「劣后债权」归入「劣后不予分配」（清偿率 0%、实发 0）。
 */
export function calculateClaimsDistribution(
  input: ClaimsDistributionInput,
): ClaimsDistributionResult {
  const availableEstateCents = toCents(input.availableEstate, "一般破产财产总额");
  const bankruptcyCostsCents = toCents(input.bankruptcyCosts, "破产费用与共益债务");
  const securedCollateralCents = toCents(input.securedCollateralValue, "特定担保财产变现额");

  const securedRaw = new Map<string, InternalItem>();
  const employeeRaw = new Map<string, InternalItem>();
  const taxRaw = new Map<string, InternalItem>();
  const ordinaryRaw = new Map<string, InternalItem>();
  const subordinatedRaw = new Map<string, InternalItem>();

  for (const claim of input.claims) {
    const creditorName = claim.creditorName.trim() || "未命名债权人";
    const identityHint = maskIdentityHint(claim.identityCode);
    const groupKey = claim.identityCode.trim().toUpperCase() || creditorName;
    const confirmedCents = toCents(claim.confirmedAmount, `${creditorName} 确认金额`);
    if (confirmedCents <= 0) continue;

    const nature = normalizeClaimNatureLabel(claim.claimNature);
    switch (nature) {
      case "有财产担保债权":
        pushGroupedItem(securedRaw, { groupKey, creditorName, identityHint, confirmedCents });
        break;
      case "劳动债权":
        pushGroupedItem(employeeRaw, { groupKey, creditorName, identityHint, confirmedCents });
        break;
      case "税款债权":
        pushGroupedItem(taxRaw, { groupKey, creditorName, identityHint, confirmedCents });
        break;
      case "劣后债权":
        pushGroupedItem(subordinatedRaw, {
          groupKey,
          creditorName,
          identityHint,
          confirmedCents,
          note: "劣后债权，依法不参与普通破产财产分配",
        });
        break;
      case "普通债权":
      default:
        pushGroupedItem(ordinaryRaw, { groupKey, creditorName, identityHint, confirmedCents });
        break;
    }
  }

  // 1. 担保优先与未受偿差额转普通
  const securedItems = [...securedRaw.values()];
  const securedTotalCents = securedItems.reduce((sum, item) => sum + item.confirmedCents, 0);
  const securedPoolUsedCents = Math.min(securedCollateralCents, securedTotalCents);
  const securedCollateralSurplusCents = securedCollateralCents - securedPoolUsedCents;
  const securedAllocations = allocateProRataCents(
    securedPoolUsedCents,
    securedItems.map((item) => item.confirmedCents),
  );

  const securedPriorityItems: InternalItem[] = [];
  for (let i = 0; i < securedItems.length; i += 1) {
    const item = securedItems[i]!;
    const paidByCollateral = securedAllocations[i]!;
    const shortfallCents = item.confirmedCents - paidByCollateral;
    if (paidByCollateral > 0) {
      const notes = new Set<string>();
      notes.add(
        shortfallCents > 0
          ? `特定担保财产优先受偿；差额 ${centsToYuan(shortfallCents).toFixed(2)} 元转入第三顺位·普通`
          : "特定担保财产全额优先受偿",
      );
      securedPriorityItems.push({
        groupKey: item.groupKey,
        creditorName: item.creditorName,
        identityHint: item.identityHint,
        confirmedCents: paidByCollateral,
        notes,
      });
    }
    if (shortfallCents > 0) {
      pushGroupedItem(ordinaryRaw, {
        groupKey: item.groupKey,
        creditorName: item.creditorName,
        identityHint: item.identityHint,
        confirmedCents: shortfallCents,
        note: "担保物变现不足转普通债权",
      });
    }
  }

  // 2. 扣减破产费用与共益债务
  const paidBankruptcyCostsCents = Math.min(availableEstateCents, bankruptcyCostsCents);
  const unpaidBankruptcyCostsCents = bankruptcyCostsCents - paidBankruptcyCostsCents;
  let remainingGeneralPoolCents = availableEstateCents - paidBankruptcyCostsCents;
  const generalPoolForCreditorsCents = remainingGeneralPoolCents;

  // 3. 逐顺位分配
  const securedTier = distributeTierRows(
    "担保优先",
    securedPriorityItems,
    securedPoolUsedCents,
    "特定担保财产优先受偿",
  );

  const employeeItems = [...employeeRaw.values()];
  const employeeNeedCents = employeeItems.reduce((sum, item) => sum + item.confirmedCents, 0);
  const employeePoolCents = Math.min(remainingGeneralPoolCents, employeeNeedCents);
  remainingGeneralPoolCents -= employeePoolCents;
  const employeeTier = distributeTierRows(
    "第一顺位·职工",
    employeeItems,
    employeePoolCents,
    employeePoolCents >= employeeNeedCents ? "第一顺位全额清偿" : "第一顺位按比例清偿",
  );

  const taxItems = [...taxRaw.values()];
  const taxNeedCents = taxItems.reduce((sum, item) => sum + item.confirmedCents, 0);
  const taxPoolCents = Math.min(remainingGeneralPoolCents, taxNeedCents);
  remainingGeneralPoolCents -= taxPoolCents;
  const taxTier = distributeTierRows(
    "第二顺位·税款",
    taxItems,
    taxPoolCents,
    taxPoolCents >= taxNeedCents ? "第二顺位全额清偿" : "第二顺位按比例清偿",
  );

  const ordinaryItems = [...ordinaryRaw.values()];
  const ordinaryNeedCents = ordinaryItems.reduce((sum, item) => sum + item.confirmedCents, 0);
  const ordinaryPoolCents = Math.min(remainingGeneralPoolCents, ordinaryNeedCents);
  remainingGeneralPoolCents -= ordinaryPoolCents;
  const ordinaryTier = distributeTierRows(
    "第三顺位·普通",
    ordinaryItems,
    ordinaryPoolCents,
    ordinaryPoolCents >= ordinaryNeedCents ? "第三顺位全额清偿" : "第三顺位按比例清偿",
  );

  const subordinatedItems = [...subordinatedRaw.values()];
  const subordinatedTier = distributeTierRows(
    "劣后不予分配",
    subordinatedItems,
    0,
    "劣后债权，依法不参与普通破产财产分配",
  );

  const tierEntries: Array<{
    tier: DistributionPriorityTier;
    result: ReturnType<typeof distributeTierRows>;
  }> = [
    { tier: "担保优先", result: securedTier },
    { tier: "第一顺位·职工", result: employeeTier },
    { tier: "第二顺位·税款", result: taxTier },
    { tier: "第三顺位·普通", result: ordinaryTier },
    { tier: "劣后不予分配", result: subordinatedTier },
  ];

  const allRows = tierEntries
    .flatMap((entry) => entry.result.rows)
    .sort((a, b) => {
      const orderDiff = (TIER_ORDER.get(a.priority_tier) ?? 99) - (TIER_ORDER.get(b.priority_tier) ?? 99);
      if (orderDiff !== 0) return orderDiff;
      if (b.confirmed_amount !== a.confirmed_amount) return b.confirmed_amount - a.confirmed_amount;
      return a.creditor_name.localeCompare(b.creditor_name, "zh-Hans-CN");
    });

  const tierSummaries: DistributionTierSummary[] = tierEntries.map(({ tier, result }) => ({
    priority_tier: tier,
    count: result.rows.length,
    confirmed_amount: centsToYuan(result.confirmedTotalCents),
    payout_rate_pct: pctFromCents(result.allocatedTotalCents, result.confirmedTotalCents),
    allocated_amount: centsToYuan(result.allocatedTotalCents),
    unpaid_amount: centsToYuan(result.confirmedTotalCents - result.allocatedTotalCents),
  }));

  const totalConfirmedCents = tierEntries.reduce((sum, e) => sum + e.result.confirmedTotalCents, 0);
  const totalAllocatedCents = tierEntries.reduce((sum, e) => sum + e.result.allocatedTotalCents, 0);

  return {
    rows: allRows,
    tierSummaries,
    totals: {
      availableEstate: centsToYuan(availableEstateCents),
      bankruptcyCosts: centsToYuan(bankruptcyCostsCents),
      paidBankruptcyCosts: centsToYuan(paidBankruptcyCostsCents),
      unpaidBankruptcyCosts: centsToYuan(unpaidBankruptcyCostsCents),
      generalPoolForCreditors: centsToYuan(generalPoolForCreditorsCents),
      securedCollateralValue: centsToYuan(securedCollateralCents),
      securedPoolUsed: centsToYuan(securedPoolUsedCents),
      securedCollateralSurplus: centsToYuan(securedCollateralSurplusCents),
      remainingGeneralEstate: centsToYuan(remainingGeneralPoolCents),
      totalConfirmed: centsToYuan(totalConfirmedCents),
      totalAllocated: centsToYuan(totalAllocatedCents),
      totalUnpaid: centsToYuan(totalConfirmedCents - totalAllocatedCents),
    },
  };
}
