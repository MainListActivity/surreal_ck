import type { ClaimProgressStage } from "./claims-portal";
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

export const DISTRIBUTION_DISPOSITION_LABELS = {
  payable: "可划付",
  escrow_litigation: "依法提存（异议/诉讼未决，第119条）",
  escrow_unclaimed: "待受领提存（第118条）",
  subordinated_zero: "已确认劣后债权（顺位未及清偿 0.00）",
} as const;

export type DistributionDisposition = keyof typeof DISTRIBUTION_DISPOSITION_LABELS;

export type DistributionNoteText = {
  securedPayment: (amount: number, rate: number) => string;
  collateralShortfall: (amount: number) => string;
  reclassifiedShortfall: (hasSecuredPayment: boolean) => string;
  disputedReserve: string;
  dispositions: Readonly<Record<DistributionDisposition, string>>;
  separator: string;
};

export function distributionNotesZh(formatAmount: (amount: number) => string): DistributionNoteText {
  return {
    securedPayment: (amount, rate) => `特定变现专款受偿 ${formatAmount(amount)}，占原担保债权清偿率 ${rate.toFixed(2)}%`,
    collateralShortfall: (amount) => `差额 ${formatAmount(amount)}转入第三顺位·普通`,
    reclassifiedShortfall: (hasSecuredPayment) => hasSecuredPayment
      ? "担保物变现不足转普通债权" : `担保物变现不足转普通债权（专款受偿 ${formatAmount(0)}，原担保清偿率 0.00%）`,
    disputedReserve: "第119条涉诉未决争议差额预留提存",
    dispositions: DISTRIBUTION_DISPOSITION_LABELS,
    separator: "；",
  };
}

const distributionNoteTextZh = distributionNotesZh(amount => `${amount.toFixed(2)} 元`);

export type DistributionClaimInput = {
  creditorName: string;
  identityCode: string;
  rosterId?: string;
  submissionId?: string;
  claimNature?: string;
  collateralTag?: string;
  portalStage?: ClaimProgressStage | null;
  confirmedAmount: number;
  unconfirmedAmount?: number;
};

export type SecuredCollateralPool = {
  collateralTag?: string;
  identityCode?: string;
  rosterId?: string;
  realizedNetValue: number;
};

export type ClaimsDistributionInput = {
  /** 辅助录入的一般财产，不含下列台账变现额。 */
  availableEstate?: number;
  bankruptcyCosts: number;
  /** 兼容旧测算。提供逐笔资金池或台账时，以明细为准。 */
  securedCollateralValue?: number;
  /** 额外的特定变现专款，与 assets 中的台账资产分别计入。 */
  securedPools?: readonly SecuredCollateralPool[];
  assets?: readonly (SecuredCollateralPool & { status: string })[];
  payoutRosterIds?: ReadonlySet<string>;
  reserveDisputedLitigation?: boolean;
  claims: readonly DistributionClaimInput[];
};

export type DistributionRow = {
  creditor_name: string;
  identity_hint: string;
  roster_id?: string;
  submission_ids: string[];
  priority_tier: DistributionPriorityTier;
  confirmed_amount: number;
  payout_rate_pct: number;
  allocated_amount: number;
  unpaid_amount: number;
  disposition: DistributionDisposition;
  is_disputed_reserve?: boolean;
  original_secured_amount?: number;
  original_secured_payout_rate_pct?: number;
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
    unmatchedSecuredCollateral: number;
    unconfirmed: number;
    disputedReserve: number;
    remainingGeneralEstate: number;
    totalConfirmed: number;
    totalAllocated: number;
    totalUnpaid: number;
  };
};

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
  const cents = Math.round(amount * 100 + 1e-9);
  if (!Number.isSafeInteger(cents)) throw new Error(`${fieldLabel}超出可计算范围`);
  return cents;
}

/** 整数分转元（保留两位小数）。 */
export function centsToYuan(cents: number): number {
  return Math.round(cents) / 100;
}

/** 脱敏证件尾号：仅暴露后 4 位「尾号 XXXX」，严禁写入完整证件号。 */
export function maskIdentityHint(identityCode: string): string {
  const cleaned = identityCode.trim();
  if (!cleaned) return "尾号 —";
  const visible = cleaned.length > 4 ? cleaned.slice(-4) : cleaned.slice(1);
  return `尾号 ${(visible || "*").replace(/[^A-Z0-9*]/giu, "*")}`;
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
  const totalWeight = sumCents(weightsCents.map((cents) => Math.max(0, cents)));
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

function sumCents(values: Iterable<number>): number {
  let total = 0;
  for (const value of values) total += value;
  if (!Number.isSafeInteger(total)) throw new Error("合计金额超出可计算范围");
  return total;
}

const REMUNERATION_BANDS = [
  [1_000_000, 1200],
  [5_000_000, 1000],
  [10_000_000, 800],
  [50_000_000, 600],
  [100_000_000, 300],
  [500_000_000, 100],
  [Number.POSITIVE_INFINITY, 50],
] as const;

/** 第 2 条按一般财产（含担保溢价）分档，第 13 条另按第 2 条各档限额的 10% 计算。 */
export function calculateAdministratorRemuneration(
  distributableValue: number,
  options: { securedRealizationValue?: number; rates?: "statutory" | "scenario" } = {},
) {
  const valueCents = toCents(distributableValue, "可分配财产价值");
  const securedCents = toCents(options.securedRealizationValue ?? 0, "担保物价值");
  let start = 0;
  let total = 0;
  let securedTotal = 0;
  const bands = REMUNERATION_BANDS.map(([limit, statutoryRate], index) => {
    const rate = options.rates === "scenario" && index >= 5 ? statutoryRate * 2 : statutoryRate;
    const portion = (cents: number) => Math.max(0, Math.min(limit * 100, cents) - start * 100);
    const amount = portion(valueCents);
    const maximum = Number(BigInt(amount) * BigInt(rate) / 10_000n);
    total += maximum;
    securedTotal += Number(BigInt(portion(securedCents)) * BigInt(statutoryRate) / 100_000n);
    const band = {
      from: start,
      to: Number.isFinite(limit) ? limit : null,
      ratePct: rate / 100,
      value: centsToYuan(amount),
      maximum: centsToYuan(maximum),
    };
    start = limit;
    return band;
  });
  return { bands, maximum: centsToYuan(total), securedMaximum: centsToYuan(securedTotal) };
}

type InternalItem = {
  groupKey: string;
  creditorName: string;
  identityHint: string;
  identityCode: string;
  rosterId?: string;
  submissionId?: string;
  collateralTag?: string;
  disposition: DistributionDisposition;
  confirmedCents: number;
  isDisputedReserve?: boolean;
};

type GroupedItem = Pick<InternalItem,
  "creditorName" | "identityHint" | "rosterId" | "disposition" | "confirmedCents" | "isDisputedReserve"> & {
  submissionIds: Set<string>;
  originalSecuredCents: number;
  notes: Set<string>;
};

export function isDisputed(stage: DistributionClaimInput["portalStage"]): boolean {
  return stage === "objected" || stage === "litigation_pending";
}

function groupItem(
  groups: Map<string, GroupedItem>,
  item: InternalItem,
  confirmedCents: number,
  options: { note?: string; securedOriginal?: number; separateByTag?: boolean } = {},
): void {
  if (!confirmedCents) return;
  const key = JSON.stringify([
    item.groupKey, item.disposition, options.separateByTag ? item.collateralTag : null,
    item.isDisputedReserve ? item.submissionId ?? true : false,
  ]);
  const group = groups.get(key) ?? {
    creditorName: item.creditorName,
    identityHint: item.identityHint,
    rosterId: item.rosterId,
    disposition: item.disposition,
    isDisputedReserve: item.isDisputedReserve,
    confirmedCents: 0,
    submissionIds: new Set<string>(),
    originalSecuredCents: 0,
    notes: new Set<string>(),
  };
  group.confirmedCents += confirmedCents;
  group.originalSecuredCents += options.securedOriginal ?? 0;
  if (options.note) group.notes.add(options.note);
  if (item.submissionId) group.submissionIds.add(item.submissionId);
  groups.set(key, group);
}

function distributeTierRows(
  tier: DistributionPriorityTier,
  items: Iterable<GroupedItem>,
  poolCents: number,
  noteText: DistributionNoteText,
): { rows: DistributionRow[]; allocatedTotalCents: number; confirmedTotalCents: number } {
  const groups = [...items];
  const weights = groups.map((item) => item.confirmedCents);
  const confirmedTotalCents = sumCents(weights);
  const allocations = allocateProRataCents(poolCents, weights);
  const rows = groups.map((item, index): DistributionRow => {
    const allocated = allocations[index]!;
    const original = item.originalSecuredCents;
    const originalRate = pctFromCents(allocated, original);
    const details = original > 0
      ? [noteText.securedPayment(centsToYuan(allocated), originalRate)]
      : [];
    if (item.isDisputedReserve) details.push(noteText.disputedReserve);
    return {
      creditor_name: item.creditorName,
      identity_hint: item.identityHint,
      roster_id: item.rosterId,
      submission_ids: [...item.submissionIds],
      priority_tier: tier,
      confirmed_amount: centsToYuan(item.confirmedCents),
      payout_rate_pct: pctFromCents(allocated, item.confirmedCents),
      allocated_amount: centsToYuan(allocated),
      unpaid_amount: centsToYuan(item.confirmedCents - allocated),
      disposition: item.disposition,
      ...(item.isDisputedReserve && { is_disputed_reserve: true }),
      ...(original > 0 && {
        original_secured_amount: centsToYuan(original),
        original_secured_payout_rate_pct: originalRate,
      }),
      note: [...details, ...item.notes, noteText.dispositions[item.disposition]].join(noteText.separator),
    };
  });
  return { rows, allocatedTotalCents: sumCents(allocations), confirmedTotalCents };
}

type CollateralPool = { tag?: string; owner?: string; cents: number };

function readCollateral(input: ClaimsDistributionInput) {
  const pools = new Map<string, CollateralPool>();
  const generalAmounts = [toCents(input.availableEstate ?? 0, "一般破产财产总额")];
  const detailed = input.assets !== undefined || input.securedPools !== undefined;
  function addPool(asset: SecuredCollateralPool, generalWhenUnbound: boolean) {
    const cents = toCents(asset.realizedNetValue, "财产变现净额");
    const tag = asset.collateralTag?.trim() || undefined;
    const owner = asset.rosterId?.trim() || asset.identityCode?.trim().toUpperCase() || undefined;
    if (!tag && !owner && generalWhenUnbound) {
      generalAmounts.push(cents);
      return;
    }
    const key = JSON.stringify([tag, owner]);
    const pool = pools.get(key) ?? { tag, owner, cents: 0 };
    pool.cents = sumCents([pool.cents, cents]);
    pools.set(key, pool);
  }
  for (const pool of input.securedPools ?? []) addPool(pool, false);
  for (const asset of input.assets ?? []) {
    if (asset.status === "realized") addPool(asset, true);
  }
  if (!detailed) addPool({ realizedNetValue: input.securedCollateralValue ?? 0 }, false);
  const priority = (pool: CollateralPool) => (pool.tag ? 2 : 0) + (pool.owner ? 1 : 0);
  return {
    detailed,
    general: sumCents(generalAmounts),
    pools: [...pools.values()].sort((left, right) => priority(right) - priority(left)),
  };
}

function allocateCollateral(items: readonly InternalItem[], pools: readonly CollateralPool[], detailed: boolean) {
  const original = items.map((item) => item.confirmedCents);
  const remaining = [...original];
  const byTag = new Map<string, number[]>();
  const byOwner = new Map<string, number[]>();
  function indexBy(index: Map<string, number[]>, key: string | undefined, value: number) {
    if (!key) return;
    const entries = index.get(key) ?? [];
    entries.push(value);
    index.set(key, entries);
  }
  for (const [index, item] of items.entries()) {
    indexBy(byTag, item.collateralTag, index);
    indexBy(byOwner, item.identityCode, index);
    indexBy(byOwner, item.rosterId, index);
  }

  let surplus = 0;
  let unmatched = 0;
  for (const pool of pools) {
    if (!pool.cents) continue;
    const ownerItems = pool.owner ? byOwner.get(pool.owner) ?? [] : undefined;
    const tagged = pool.tag ? byTag.get(pool.tag) ?? [] : undefined;
    let eligible = tagged ?? ownerItems ?? items.map((_, index) => index);
    if (tagged && ownerItems) {
      const ownerSet = new Set(ownerItems);
      eligible = tagged.filter((index) => ownerSet.has(index));
      if (eligible.length === 0) eligible = ownerItems.filter((index) => !items[index]!.collateralTag);
    }
    if (detailed && eligible.length === 0) {
      unmatched += pool.cents;
      continue;
    }
    const allocated = allocateProRataCents(pool.cents, eligible.map((index) => remaining[index]!));
    eligible.forEach((index, position) => { remaining[index] = remaining[index]! - allocated[position]!; });
    surplus += pool.cents - sumCents(allocated);
  }
  return { remaining, surplus, unmatched };
}

/** 逐笔担保分配、剩余一般财产按法定顺位分配，全部以整数分运算。 */
export function calculateClaimsDistribution(
  input: ClaimsDistributionInput,
  noteText: DistributionNoteText = distributionNoteTextZh,
): ClaimsDistributionResult {
  const bankruptcyCosts = toCents(input.bankruptcyCosts, "破产费用与共益债务");
  const collateral = readCollateral(input);
  const securedValue = sumCents(collateral.pools.map((pool) => pool.cents));
  const secured: InternalItem[] = [];
  const grouped = new Map(DISTRIBUTION_PRIORITY_TIERS.map((tier) => [tier, new Map<string, GroupedItem>()]));
  const claimTiers = {
    劳动债权: "第一顺位·职工",
    税款债权: "第二顺位·税款",
    普通债权: "第三顺位·普通",
    劣后债权: "劣后不予分配",
  } as const;
  let unconfirmed = 0;
  let disputedReserve = 0;
  for (const claim of input.claims) {
    const unconfirmedCents = toCents(claim.unconfirmedAmount ?? 0, "不予确认金额");
    unconfirmed = sumCents([unconfirmed, unconfirmedCents]);
    const confirmedCents = toCents(claim.confirmedAmount, "确认金额");
    const disputed = isDisputed(claim.portalStage);
    const reserveCents = input.reserveDisputedLitigation !== false && disputed ? unconfirmedCents : 0;
    if (!confirmedCents && !reserveCents) continue;

    const nature = normalizeClaimNatureLabel(claim.claimNature ?? "");
    const creditorName = claim.creditorName.trim() || "未命名债权人";
    const identityCode = claim.identityCode.trim().toUpperCase();
    const disposition = nature === "劣后债权" ? "subordinated_zero"
      : disputed ? "escrow_litigation"
      : claim.rosterId && input.payoutRosterIds?.has(claim.rosterId) ? "payable" : "escrow_unclaimed";
    const item: InternalItem = {
      groupKey: claim.rosterId || identityCode || claim.submissionId || creditorName,
      creditorName,
      identityHint: maskIdentityHint(claim.identityCode),
      identityCode,
      rosterId: claim.rosterId,
      submissionId: claim.submissionId,
      collateralTag: claim.collateralTag?.trim() || undefined,
      disposition,
      confirmedCents,
    };
    const add = (entry: InternalItem) => {
      if (nature === "有财产担保债权") secured.push(entry);
      else groupItem(grouped.get(claimTiers[nature])!, entry, entry.confirmedCents);
    };
    if (confirmedCents) add(item);
    if (reserveCents) {
      disputedReserve = sumCents([disputedReserve, reserveCents]);
      add({ ...item, confirmedCents: reserveCents, disposition: "escrow_litigation", isDisputedReserve: true });
    }
  }

  const { remaining, surplus, unmatched } = allocateCollateral(secured, collateral.pools, collateral.detailed);
  const securedUsed = securedValue - surplus - unmatched;
  secured.forEach((item, index) => {
    const shortfall = remaining[index]!;
    const paid = item.confirmedCents - shortfall;
    groupItem(grouped.get("担保优先")!, item, paid, {
      securedOriginal: item.confirmedCents,
      separateByTag: collateral.detailed,
      note: shortfall > 0 ? noteText.collateralShortfall(centsToYuan(shortfall)) : undefined,
    });
    groupItem(grouped.get("第三顺位·普通")!, item, shortfall, {
      note: noteText.reclassifiedShortfall(paid > 0),
    });
  });

  const grossGeneral = sumCents([collateral.general, surplus]);
  const paidCosts = Math.min(grossGeneral, bankruptcyCosts);
  const generalPool = grossGeneral - paidCosts;
  let remainingGeneral = generalPool;
  const rows: DistributionRow[] = [];
  const tierSummaries = DISTRIBUTION_PRIORITY_TIERS.map((tier): DistributionTierSummary => {
    const pool = tier === "担保优先" ? securedUsed : tier === "劣后不予分配" ? 0 : remainingGeneral;
    const result = distributeTierRows(tier, grouped.get(tier)!.values(), pool, noteText);
    if (tier !== "担保优先") remainingGeneral -= result.allocatedTotalCents;
    rows.push(...result.rows.sort((a, b) =>
      b.confirmed_amount - a.confirmed_amount || a.creditor_name.localeCompare(b.creditor_name, "zh-Hans-CN")));
    return {
      priority_tier: tier,
      count: result.rows.length,
      confirmed_amount: centsToYuan(result.confirmedTotalCents),
      payout_rate_pct: pctFromCents(result.allocatedTotalCents, result.confirmedTotalCents),
      allocated_amount: centsToYuan(result.allocatedTotalCents),
      unpaid_amount: centsToYuan(result.confirmedTotalCents - result.allocatedTotalCents),
    };
  });
  const totalConfirmed = sumCents(tierSummaries.map((tier) => toCents(tier.confirmed_amount)));
  const totalAllocated = sumCents(tierSummaries.map((tier) => toCents(tier.allocated_amount)));
  return {
    rows,
    tierSummaries,
    totals: {
      availableEstate: centsToYuan(collateral.general),
      bankruptcyCosts: centsToYuan(bankruptcyCosts),
      paidBankruptcyCosts: centsToYuan(paidCosts),
      unpaidBankruptcyCosts: centsToYuan(bankruptcyCosts - paidCosts),
      generalPoolForCreditors: centsToYuan(generalPool),
      securedCollateralValue: centsToYuan(securedValue),
      securedPoolUsed: centsToYuan(securedUsed),
      securedCollateralSurplus: centsToYuan(surplus),
      unmatchedSecuredCollateral: centsToYuan(unmatched),
      unconfirmed: centsToYuan(unconfirmed),
      disputedReserve: centsToYuan(disputedReserve),
      remainingGeneralEstate: centsToYuan(remainingGeneral),
      totalConfirmed: centsToYuan(totalConfirmed),
      totalAllocated: centsToYuan(totalAllocated),
      totalUnpaid: centsToYuan(totalConfirmed - totalAllocated),
    },
  };
}

export const SUPPLEMENTAL_PRIORITY_TIERS = ["第一顺位·职工", "第二顺位·税款", "第三顺位·普通"] as const;

export type SupplementalDistributionClaim = {
  originalItemId?: string;
  creditorName: string;
  identityHint: string;
  rosterId?: string;
  submissionIds: readonly string[];
  priorityTier: DistributionPriorityTier;
  unpaidAmount: number;
  canPay: boolean;
  litigationPending?: boolean;
  isDisputedReserve?: boolean;
  forfeited?: boolean;
};

/** 冲回款进入一般财产，同顺位按未偿余额比例分配。 */
export function calculateSupplementalDistribution(
  poolAmount: number,
  claims: readonly SupplementalDistributionClaim[],
) {
  const poolCents = toCents(poolAmount, "可追加分配资金");
  const lostReserveSubmissions = new Set(claims.flatMap((claim) =>
    claim.forfeited && claim.isDisputedReserve ? claim.submissionIds : []));
  let remaining = poolCents;
  const rows: (DistributionRow & { originalItemId?: string })[] = [];
  for (const tier of SUPPLEMENTAL_PRIORITY_TIERS) {
    if (remaining === 0) break;
    const eligible = claims.filter((claim) => !claim.forfeited && claim.priorityTier === tier
      && !(claim.isDisputedReserve && claim.submissionIds.some((id) => lostReserveSubmissions.has(id))));
    const weights = eligible.map((claim) => toCents(claim.unpaidAmount, "未偿余额"));
    const amounts = allocateProRataCents(remaining, weights);
    eligible.forEach((claim, index) => {
      const allocated = amounts[index]!;
      if (allocated === 0) return;
      const unpaid = weights[index]!;
      const disputed = claim.litigationPending ?? claim.isDisputedReserve;
      const disposition = disputed ? "escrow_litigation" : claim.canPay ? "payable" : "escrow_unclaimed";
      rows.push({
        originalItemId: claim.originalItemId,
        creditor_name: claim.creditorName,
        identity_hint: claim.identityHint,
        roster_id: claim.rosterId,
        submission_ids: [...claim.submissionIds],
        priority_tier: tier,
        confirmed_amount: centsToYuan(unpaid),
        allocated_amount: centsToYuan(allocated),
        unpaid_amount: centsToYuan(unpaid - allocated),
        payout_rate_pct: pctFromCents(allocated, unpaid),
        disposition,
        ...(claim.isDisputedReserve && { is_disputed_reserve: true }),
        note: claim.isDisputedReserve && disputed
          ? "第119条涉诉未决争议差额预留提存" : DISTRIBUTION_DISPOSITION_LABELS[disposition],
      });
    });
    remaining -= sumCents(amounts);
  }
  return { rows, allocatedAmount: centsToYuan(poolCents - remaining), remainingPool: centsToYuan(remaining) };
}
