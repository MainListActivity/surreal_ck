import { formatBeijingTime } from "./date-format";

export const RESOLUTION_THRESHOLD_KINDS = ["ordinary", "special", "reorganization_grouped"] as const;
export type ResolutionThresholdKind = typeof RESOLUTION_THRESHOLD_KINDS[number];
export type UnsecuredResolutionThreshold = Exclude<ResolutionThresholdKind, "reorganization_grouped">;

export const RESOLUTION_THRESHOLD_LABELS: Record<ResolutionThresholdKind, string> = {
  ordinary: "破产清算 / 一般决议（人数 > 50% 且无担保债权额 ≥ 50%，第 64 条）",
  special: "破产和解 / 特别决议（人数 > 50% 且无担保债权额 ≥ 2/3，第 97 条）",
  reorganization_grouped: "破产重整计划草案分组表决（各债权组均需人数 > 50% 且本组额 ≥ 2/3，第 82/84 条）",
};

export const POLL_MATTER_TYPES = ["other", "conciliation_agreement", "distribution_plan"] as const;
export type PollMatterType = typeof POLL_MATTER_TYPES[number];

export const POLL_MATTER_TYPE_SHORT_LABELS: Record<PollMatterType, string> = {
  other: "其他",
  conciliation_agreement: "和解协议",
  distribution_plan: "破产财产分配方案",
};

export const POLL_MATTER_TYPE_LABELS: Record<PollMatterType, string> = {
  other: "其他事项（未放弃优先受偿权的有财产担保债权人计入人数基数，不计入无财产担保金额基数）",
  conciliation_agreement: "和解协议（第 59 条第 3 款：未放弃优先受偿权的有财产担保债权人不享有表决权）",
  distribution_plan: "破产财产分配方案（第 59 条第 3 款：未放弃优先受偿权的有财产担保债权人不享有表决权）",
};

/** 依《企业破产法》第 59 条第 3 款：未放弃优先受偿权的仅有财产担保债权人仅对和解协议、破产财产分配方案不享有表决权。 */
export const SECURED_ONLY_INELIGIBLE_REASON = "无表决权（第 59 条第 3 款），不计入";

export type VotingBasisMember = {
  subject: string;
  name: string;
  attended: boolean;
  unsecuredAmount: number;
  securedOnly: boolean;
};

export type BallotVotingAnnotation = {
  counted: boolean;
  effectiveWeight: number;
  ineligibleReason?: string;
};

export function securedOnlyHasVotingRights(matterType: PollMatterType): boolean {
  return matterType === "other";
}

export function resolvePollMatterType(raw: unknown): { matterType: PollMatterType; isLegacyDefault: boolean } {
  if (raw === "other" || raw === "conciliation_agreement" || raw === "distribution_plan") {
    return { matterType: raw, isLegacyDefault: false };
  }
  return { matterType: "other", isLegacyDefault: true };
}

export function formatPollMatterTypeLabel(matterType: PollMatterType, isLegacyDefault = false): string {
  const shortLabel = POLL_MATTER_TYPE_SHORT_LABELS[matterType];
  return isLegacyDefault ? `${shortLabel}（存量表决默认）` : shortLabel;
}

export function describeDualVotingBases(matterType: PollMatterType): {
  headcountBasisText: string;
  amountBasisText: string;
} {
  const amountBasisText =
    "金额基数：核定无财产担保债权总额（含普通债权及放弃优先受偿权的有担保债权部分；不含未放弃优先受偿权的有财产担保债权额）";
  if (securedOnlyHasVotingRights(matterType)) {
    return {
      headcountBasisText:
        "人数基数：出席且对本事项有表决权的债权人（含无财产担保债权人及未放弃优先受偿权的仅有财产担保债权人，第 59 条第 3 款）",
      amountBasisText,
    };
  }
  return {
    headcountBasisText:
      `人数基数：出席且对本事项有表决权的无财产担保债权人（本事项为「${POLL_MATTER_TYPE_SHORT_LABELS[matterType]}」，依第 59 条第 3 款排除未放弃优先受偿权的仅有财产担保债权人）`,
    amountBasisText,
  };
}

export const VOTING_WEIGHT_BASIS_KINDS = [
  "case_approved",
  "case_approved_with_temporary",
  "roster_column",
  "manual_override",
  "unapproved_statutory",
] as const;
export type VotingWeightBasisKind = typeof VOTING_WEIGHT_BASIS_KINDS[number];

export const VOTING_WEIGHT_BASIS_LABELS: Record<VotingWeightBasisKind, string> = {
  case_approved: "案件核定无财产担保债权额",
  case_approved_with_temporary: "案件核定无财产担保债权额（含法院临时确定债权额，破产法第 59 条第 2 款）",
  roster_column: "名册无财产担保债权额字段",
  manual_override: "管理人手动核定基数",
  unapproved_statutory: "无核定债权额（按《企业破产法》第 59 条第 2 款，债权尚未确定且未经法院临时确定债权额的，不得行使表决权）",
};

export const ABSENT_AND_ABSTAIN_RULE_TEXT =
  "缺席有表决权债权人不计入「出席会议的有表决权债权人人数」分母，但其核定无财产担保债权额计入「无财产担保债权总额」分母；"
  + "出席会议但投弃权票或未投票的有表决权债权人，同时计入人数分母与无财产担保债权总额分母，均不计入赞成人数与赞成债权额。";

export type Article64EvaluationInput = {
  threshold: UnsecuredResolutionThreshold;
  approveCount: number;
  approveWeight: number;
  totalAttendees: number;
  totalUnsecuredWeight: number;
  weightBasis?: VotingWeightBasisKind;
  matterType?: PollMatterType;
  matterTypeIsLegacyDefault?: boolean;
  eligibleTotalCount?: number;
  absentCount?: number;
  securedOnlyInHeadcountCount?: number;
  abstainCount?: number;
  abstainWeight?: number;
  unvotedAttendeeCount?: number;
  unvotedAttendeeWeight?: number;
  securedOnlyCount?: number;
  unapprovedCount?: number;
  headcountBasisMembers?: readonly VotingBasisMember[];
  amountBasisMembers?: readonly VotingBasisMember[];
};

export type Article64Evaluation = {
  threshold: UnsecuredResolutionThreshold;
  approveCount: number;
  approveWeight: number;
  totalAttendees: number;
  totalUnsecuredWeight: number;
  countRatio: number;
  weightRatio: number;
  countPercentText: string;
  weightPercentText: string;
  requiredWeightLabel: string;
  countPassed: boolean;
  weightPassed: boolean;
  passed: boolean;
  basisInsufficient: boolean;
  weightBasis: VotingWeightBasisKind;
  weightBasisLabel: string;
  matterType: PollMatterType;
  matterTypeIsLegacyDefault: boolean;
  matterTypeLabel: string;
  headcountBasisText: string;
  amountBasisText: string;
  headcountBasisMembers: VotingBasisMember[];
  amountBasisMembers: VotingBasisMember[];
  eligibleTotalCount?: number;
  absentCount?: number;
  securedOnlyInHeadcountCount: number;
  countConditionText: string;
  weightConditionText: string;
  absentAndAbstainRuleText: string;
  abstainCount: number;
  abstainWeight: number;
  unvotedAttendeeCount: number;
  unvotedAttendeeWeight: number;
  securedOnlyCount: number;
  unapprovedCount: number;
  summaryText: string;
};

export const REORG_VOTING_GROUP_KEYS = ["secured", "employee", "tax", "ordinary", "small_ordinary", "equity"] as const;
export type ReorgVotingGroupKey = typeof REORG_VOTING_GROUP_KEYS[number];
export type ReorgVotingShares = Partial<Record<ReorgVotingGroupKey, number>>;
export const REORG_VOTING_GROUP_LABELS: Record<ReorgVotingGroupKey, string> = {
  secured: "有财产担保债权组",
  employee: "职工债权组",
  tax: "税款债权组",
  ordinary: "普通债权组",
  small_ordinary: "小额普通债权组",
  equity: "出资人组",
};
const REORG_GROUP_ALIASES: Record<ReorgVotingGroupKey, readonly string[]> = {
  secured: ["有财产担保债权", "担保债权", "担保债权组", "担保组"],
  employee: ["劳动债权", "劳动债权组", "职工债权", "职工组"],
  tax: ["税款债权", "税收债权", "税收债权组", "税款组"],
  ordinary: ["普通债权", "普通组", "无财产担保债权"],
  small_ordinary: ["小额普通债权", "小额债权", "小额债权组", "smallordinary"],
  equity: ["出资人", "股东组"],
};
const groupByAlias = new Map(REORG_VOTING_GROUP_KEYS.flatMap((key) =>
  [key, REORG_VOTING_GROUP_LABELS[key], ...REORG_GROUP_ALIASES[key]].map((label) => [label, key] as const),
));

/** 同一主体可以同时在多个表决组持有份额。同组重复条目按金额相加。 */
export function parseReorgGroupSummary(summary: unknown): ReorgVotingShares {
  if (typeof summary === "string") {
    const text = summary.normalize("NFKC").trim();
    if (text.startsWith("{")) {
      try { return parseReorgGroupSummary(JSON.parse(text)); }
      catch { return {}; }
    }
    return sumReorgGroupEntries(text.split(/[;\r\n]+/u).flatMap((entry) => {
      const match = /^(.*?)\s*[:=]?\s*([+-]?[\d,.]+)\s*元?$/u.exec(entry.trim());
      return match ? [[match[1], match[2]]] : [];
    }));
  }
  return summary !== null && typeof summary === "object" && !Array.isArray(summary)
    ? sumReorgGroupEntries(Object.entries(summary))
    : {};
}

function sumReorgGroupEntries(entries: readonly (readonly [unknown, unknown])[]): ReorgVotingShares {
  const totals = new Map<ReorgVotingGroupKey, bigint>();
  for (const [label, value] of entries) {
    if (typeof label !== "string") continue;
    const key = groupByAlias.get(label.normalize("NFKC").trim().toLowerCase().replace(/[\s-]+/gu, "_"));
    if (!key) continue;
    const amount = typeof value === "string" ? value.normalize("NFKC").trim() : value;
    const normalized = typeof amount === "string" && /^\+?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/u.test(amount)
      ? amount.replaceAll(",", "")
      : amount;
    const scaled = scaleFixed4(typeof normalized === "string" || typeof normalized === "number" ? normalized : 0);
    if (scaled > 0n) totals.set(key, (totals.get(key) ?? 0n) + scaled);
  }
  return Object.fromEntries([...totals].map(([key, total]) => [key, fixed4ToNumber(total)]));
}

export type ReorgVotingGroupBasis = { totalAttendees: number; totalAmount: number; totalMembers?: number };
export type ReorgVotingBases = Partial<Record<ReorgVotingGroupKey, ReorgVotingGroupBasis>>;
export type ReorgVotingBallot = {
  subject: string;
  optionKey: string;
  reorgGroups: Readonly<ReorgVotingShares>;
  attendeeName?: string;
};
export type EmployeeOfflineBallot = {
  approveCount: number;
  approveAmount: number;
  nonApproveCount: number;
  nonApproveAmount: number;
  reference: string;
};
export type ReorgVotingGroupResult = ReorgVotingGroupBasis & {
  key: ReorgVotingGroupKey;
  approveCount: number;
  approveAmount: number;
  countPercentText: string;
  amountPercentText: string;
  status: "passed" | "failed" | "basis_insufficient";
};
export type ReorganizationGroupedEvaluation = {
  status: "all_passed" | "partial_failed" | "all_failed" | "basis_insufficient";
  groups: ReorgVotingGroupResult[];
  summaryText: string;
};

export type ReorganizationGroupedSummary = Pick<ReorganizationGroupedEvaluation, "status" | "summaryText"> & {
  groups: readonly Pick<ReorgVotingGroupResult, "key" | "status">[];
};

const EXACT_APPROVE_LABELS = new Set(["赞成", "同意", "通过", "赞成/通过"]);
const EXACT_APPROVE_KEYS = new Set(["approve", "yes", "agree", "pass"]);
const NEGATIVE_PREFIX = /^(?:不|反|弃|否)/u;
const EXACT_ABSTAIN_LABELS = new Set(["弃权", "放弃表决"]);
const EXACT_ABSTAIN_KEYS = new Set(["abstain", "waive"]);

/**
 * 从议题选项中智能识别默认“赞成/通过”项。
 * 优先级：明确正向中文标签 > 常见正向 key > 包含赞成/同意/通过且非否定词 > option_1 > 首项。
 */
export function detectApproveOptionKey(options: readonly { key: string; label: string }[]): string {
  if (!options.length) return "";
  const exactLabel = options.find((opt) => EXACT_APPROVE_LABELS.has(opt.label.trim()));
  if (exactLabel) return exactLabel.key;
  const exactKey = options.find((opt) => EXACT_APPROVE_KEYS.has(opt.key.trim().toLowerCase()));
  if (exactKey) return exactKey.key;
  const fuzzyLabel = options.find((opt) => {
    const label = opt.label.trim();
    return !NEGATIVE_PREFIX.test(label) && /(?:赞成|同意|通过)/u.test(label);
  });
  if (fuzzyLabel) return fuzzyLabel.key;
  const firstOption = options.find((opt) => opt.key === "option_1");
  return firstOption ? firstOption.key : options[0]!.key;
}

/** 从议题选项中识别“弃权”项（无则返回 undefined）。 */
export function detectAbstainOptionKey(options: readonly { key: string; label: string }[]): string | undefined {
  if (!options.length) return undefined;
  const exactLabel = options.find((opt) => EXACT_ABSTAIN_LABELS.has(opt.label.trim()));
  if (exactLabel) return exactLabel.key;
  const exactKey = options.find((opt) => EXACT_ABSTAIN_KEYS.has(opt.key.trim().toLowerCase()));
  if (exactKey) return exactKey.key;
  return options.find((opt) => /弃权/u.test(opt.label.trim()))?.key;
}

function toSafeNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function resolveBasisOverride(
  raw: number | string | null | undefined,
  fallback: number,
  integer = false,
): number {
  if (raw === null || raw === undefined) return fallback;

  let parsed: number;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return fallback;
    parsed = Number(trimmed);
  } else {
    parsed = raw;
  }

  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return integer ? Math.floor(parsed) : parsed;
}

function formatRatioPercent(numerator: number, denominator: number): string {
  if (denominator <= 0) return "—";
  const pct = (numerator / denominator) * 100;
  return `${pct.toFixed(2)}%`;
}

/** 先按十进制四舍五入，再以整数比较法定门槛。 */
export function scaleFixed4(value: number | string): bigint {
  const match = /^\+?(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/iu.exec(String(value));
  if (!match || !Number.isFinite(Number(value)) || Number(value) <= 0) return 0n;
  const [, integer, fraction = "", exponent = "0"] = match;
  const digits = BigInt(integer + fraction);
  const shift = 4 + Number(exponent) - fraction.length;
  if (shift >= 0) return digits * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return (digits + divisor / 2n) / divisor;
}

export function fixed4ToNumber(value: bigint): number {
  return Number(value / 10_000n) + Number(value % 10_000n) / 10_000;
}

/** 出席人数只计正权重主体，债权额取全体正权重主体的合计。 */
export function calculateUnsecuredVotingBasis(
  scaledWeights: ReadonlyMap<string, bigint>,
  attended: ReadonlySet<string>,
): { totalAttendees: number; totalUnsecuredWeight: number } {
  let totalAttendees = 0;
  let total = 0n;
  for (const [subject, weight] of scaledWeights) {
    if (weight <= 0n) continue;
    total += weight;
    if (attended.has(subject)) totalAttendees++;
  }
  return { totalAttendees, totalUnsecuredWeight: fixed4ToNumber(total) };
}

/**
 * 《企业破产法》第 64 条一般决议及第 97 条和解特别决议实时判定。
 * - 一般决议：出席会议的有表决权债权人过半数（严格 > 50%），且所代表债权额占无财产担保债权总额半数以上（≥ 50%）。
 * - 和解特别决议：出席人数过半（> 50%），且所代表债权额占无财产担保债权总额三分之二以上（≥ 2/3）。
 */
export function evaluateBankruptcyArticle64(input: Article64EvaluationInput): Article64Evaluation {
  const approveCount = Math.max(0, Math.floor(toSafeNonNegative(input.approveCount)));
  const approveWeight = toSafeNonNegative(input.approveWeight);
  const totalAttendees = Math.max(0, Math.floor(toSafeNonNegative(input.totalAttendees)));
  const totalUnsecuredWeight = toSafeNonNegative(input.totalUnsecuredWeight);
  const scaledApprove = scaleFixed4(approveWeight);
  const scaledTotal = scaleFixed4(totalUnsecuredWeight);
  const basisInsufficient = totalAttendees <= 0 || scaledTotal <= 0n;

  const countRatio = totalAttendees > 0 ? approveCount / totalAttendees : 0;
  const weightRatio = totalUnsecuredWeight > 0 ? approveWeight / totalUnsecuredWeight : 0;

  // 人数须严格过半：approveCount * 2 > totalAttendees
  const countPassed = totalAttendees > 0 && approveCount * 2 > totalAttendees;

  const weightPassed = scaledTotal > 0n && (
    input.threshold === "special"
      ? scaledApprove * 3n >= scaledTotal * 2n
      : scaledApprove * 2n >= scaledTotal
  );

  const passed = !basisInsufficient && countPassed && weightPassed;
  const requiredWeightLabel = input.threshold === "special" ? "≥ 2/3 (66.67%)" : "≥ 50%";
  const countPercentText = formatRatioPercent(approveCount, totalAttendees);
  const weightPercentText = formatRatioPercent(approveWeight, totalUnsecuredWeight);
  const weightBasis: VotingWeightBasisKind = input.weightBasis ?? (scaledTotal > 0n ? "case_approved" : "unapproved_statutory");
  const weightBasisLabel = VOTING_WEIGHT_BASIS_LABELS[weightBasis];
  const matterType: PollMatterType = input.matterType ?? "other";
  const matterTypeIsLegacyDefault = input.matterTypeIsLegacyDefault ?? (input.matterType === undefined);
  const matterTypeLabel = formatPollMatterTypeLabel(matterType, matterTypeIsLegacyDefault);
  const { headcountBasisText, amountBasisText } = describeDualVotingBases(matterType);
  const eligibleTotalCount = input.eligibleTotalCount !== undefined
    ? Math.max(0, Math.floor(toSafeNonNegative(input.eligibleTotalCount)))
    : undefined;
  const absentCount = input.absentCount !== undefined
    ? Math.max(0, Math.floor(toSafeNonNegative(input.absentCount)))
    : eligibleTotalCount !== undefined
      ? Math.max(0, eligibleTotalCount - totalAttendees)
      : undefined;
  const securedOnlyInHeadcountCount = Math.max(0, Math.floor(toSafeNonNegative(input.securedOnlyInHeadcountCount ?? 0)));
  const abstainCount = Math.max(0, Math.floor(toSafeNonNegative(input.abstainCount ?? 0)));
  const abstainWeight = toSafeNonNegative(input.abstainWeight ?? 0);
  const unvotedAttendeeCount = Math.max(0, Math.floor(toSafeNonNegative(input.unvotedAttendeeCount ?? 0)));
  const unvotedAttendeeWeight = toSafeNonNegative(input.unvotedAttendeeWeight ?? 0);
  const securedOnlyCount = Math.max(0, Math.floor(toSafeNonNegative(input.securedOnlyCount ?? 0)));
  const unapprovedCount = Math.max(0, Math.floor(toSafeNonNegative(input.unapprovedCount ?? 0)));

  const countConditionText = totalAttendees > 0
    ? `人数条件：${approveCount}/${totalAttendees} 人（${countPercentText}，法定须 > 50%）— ${countPassed ? "达标" : "未达标"}`
    : "人数条件：出席有表决权人数为 0，待核定";
  const weightConditionText = scaledTotal > 0n
    ? `金额条件：${formatVotingAmount(approveWeight)} / ${formatVotingAmount(totalUnsecuredWeight)} 元（${weightPercentText}，法定须 ${requiredWeightLabel}）— ${weightPassed ? "达标" : "未达标"}`
    : "金额条件：无财产担保债权总额为 0，待核定";

  let summaryText: string;
  if (basisInsufficient) {
    if (weightBasis === "unapproved_statutory" && scaledTotal <= 0n) {
      summaryText = "待核定：未取得案件核定无财产担保债权额（按《企业破产法》第 59 条第 2 款，债权尚未确定且未经法院临时确定债权额的不得行使表决权）";
    } else if (scaledTotal <= 0n) {
      summaryText = "待核定：无财产担保债权总额为 0，无法判定金额条件";
    } else {
      summaryText = "待核定出席人数或无财产担保债权总额基准";
    }
  } else if (passed) {
    summaryText = `双过半通过（人数 ${approveCount}/${totalAttendees} 人 ${countPercentText} > 50%，无财产担保债权额 ${formatVotingAmount(approveWeight)}/${formatVotingAmount(totalUnsecuredWeight)} 元 ${weightPercentText} ${requiredWeightLabel}）`;
  } else {
    const reasons: string[] = [];
    if (!countPassed) reasons.push(`赞成人数 ${approveCount}/${totalAttendees} 人（${countPercentText}）未过半（需 > 50%）`);
    if (!weightPassed) reasons.push(`赞成无财产担保债权额 ${formatVotingAmount(approveWeight)}/${formatVotingAmount(totalUnsecuredWeight)} 元（${weightPercentText}）未达 ${requiredWeightLabel}`);
    summaryText = `未达双过半（${reasons.join("；")}）`;
  }

  return {
    threshold: input.threshold,
    approveCount,
    approveWeight,
    totalAttendees,
    totalUnsecuredWeight,
    countRatio,
    weightRatio,
    countPercentText,
    weightPercentText,
    requiredWeightLabel,
    countPassed,
    weightPassed,
    passed,
    basisInsufficient,
    weightBasis,
    weightBasisLabel,
    matterType,
    matterTypeIsLegacyDefault,
    matterTypeLabel,
    headcountBasisText,
    amountBasisText,
    headcountBasisMembers: input.headcountBasisMembers ? [...input.headcountBasisMembers] : [],
    amountBasisMembers: input.amountBasisMembers ? [...input.amountBasisMembers] : [],
    ...(eligibleTotalCount !== undefined ? { eligibleTotalCount } : {}),
    ...(absentCount !== undefined ? { absentCount } : {}),
    securedOnlyInHeadcountCount,
    countConditionText,
    weightConditionText,
    absentAndAbstainRuleText: ABSENT_AND_ABSTAIN_RULE_TEXT,
    abstainCount,
    abstainWeight,
    unvotedAttendeeCount,
    unvotedAttendeeWeight,
    securedOnlyCount,
    unapprovedCount,
    summaryText,
  };
}

/** 债权组分别过人数与金额门槛。出资人组按核定的出资额基准判定。 */
export function evaluateReorganizationGroupedPoll(
  ballots: readonly ReorgVotingBallot[],
  approveOptionKey: string,
  bases: Readonly<ReorgVotingBases>,
  employeeOfflineBallot?: EmployeeOfflineBallot,
): ReorganizationGroupedEvaluation {
  const finalBallots = [...new Map(ballots.map((ballot) => [ballot.subject, ballot])).values()];
  const groups: ReorgVotingGroupResult[] = [];
  for (const key of REORG_VOTING_GROUP_KEYS) {
    const basis = bases[key];
    const totalAttendees = Math.floor(toSafeNonNegative(basis?.totalAttendees ?? 0));
    const totalAmount = toSafeNonNegative(basis?.totalAmount ?? 0);
    const scaledTotal = scaleFixed4(totalAmount);
    const offline = key === "employee" ? employeeOfflineBallot : undefined;
    let approveCount = offline?.approveCount ?? 0;
    let votedCount = approveCount + (offline?.nonApproveCount ?? 0);
    let scaledApprove = scaleFixed4(offline?.approveAmount ?? 0);
    let votedAmount = scaledApprove + scaleFixed4(offline?.nonApproveAmount ?? 0);
    for (const ballot of finalBallots) {
      const share = scaleFixed4(ballot.reorgGroups[key] ?? 0);
      if (share <= 0n) continue;
      votedCount++;
      votedAmount += share;
      if (ballot.optionKey === approveOptionKey) {
        approveCount++;
        scaledApprove += share;
      }
    }
    if (!basis && !votedCount) continue;
    const countRequired = key !== "equity";
    const basisInsufficient = scaledTotal <= 0n || votedAmount > scaledTotal
      || (countRequired && votedCount > totalAttendees);
    const passed = (!countRequired || approveCount * 2 > totalAttendees) && scaledApprove * 3n >= scaledTotal * 2n;
    const approveAmount = fixed4ToNumber(scaledApprove);
    groups.push({
      key, totalAttendees, totalAmount, totalMembers: basis?.totalMembers, approveCount, approveAmount,
      countPercentText: formatRatioPercent(approveCount, totalAttendees),
      amountPercentText: formatRatioPercent(approveAmount, totalAmount),
      status: basisInsufficient ? "basis_insufficient" : passed ? "passed" : "failed",
    });
  }

  if (!groups.length || groups.some(({ status }) => status === "basis_insufficient")) {
    return { groups, status: "basis_insufficient", summaryText: "待核定分组基准" };
  }
  const failed = groups.filter(({ status }) => status === "failed");
  if (!failed.length) {
    return { groups, status: "all_passed", summaryText: "各表决组均获通过（第 86 条：自通过之日起 10 日内提请人民法院批准重整计划）" };
  }
  if (failed.length === groups.length) {
    return { groups, status: "all_failed", summaryText: "重整计划未获任何有份额表决组通过（第 88 条：未依第 87 条获批时，由人民法院裁定终止重整程序并宣告破产）" };
  }
  const names = failed.map(({ key }) => REORG_VOTING_GROUP_LABELS[key]).join("、");
  return {
    groups, status: "partial_failed",
    summaryText: `部分表决组未通过（未通过：${names}。第 87 条允许协商后再表决一次，符合法定条件的可提请法院批准。未获批准时依第 88 条裁定终止重整程序并宣告破产）`,
  };
}

export const REORG_GROUP_RESULT_LABELS: Record<ReorgVotingGroupResult["status"], string> = {
  passed: "通过",
  failed: "未通过",
  basis_insufficient: "待核定",
};

export type ResolutionAnnouncementPollSummary = {
  title: string;
  approveOptionLabel: string;
  matterType?: PollMatterType;
  matterTypeIsLegacyDefault?: boolean;
  /** 计票权重与投票时或当前数据不同的提示，由管理员决定是否保留。 */
  tallyNotice?: string;
  results: readonly { key: string; label: string; count: number; weight: number }[];
} & (
  | {
    threshold: UnsecuredResolutionThreshold;
    evaluation: Article64Evaluation;
    ballotAnnotations?: Record<string, BallotVotingAnnotation>;
  }
  | { threshold: "reorganization_grouped"; reorganizationGroups?: ReorganizationGroupedEvaluation;
      employeeOfflineBallot?: EmployeeOfflineBallot }
);

export type ResolutionAnnouncementDraftInput = {
  meetingTitle: string;
  scheduledAt: string;
  endedAt?: string;
  totalAttendees: number;
  totalUnsecuredWeight: number;
  eligibleTotalCount?: number;
  absentCount?: number;
  attendedUnsecuredWeight?: number;
  absentUnsecuredWeight?: number;
  securedOnlyCount?: number;
  unapprovedCount?: number;
  weightBasis?: VotingWeightBasisKind;
  polls: readonly ResolutionAnnouncementPollSummary[];
};

const amountFormatter = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 });
export function formatVotingAmount(value: number): string {
  return amountFormatter.format(value);
}

export function formatVotingBasisMemberText(member: VotingBasisMember): string {
  const attendance = member.attended ? "出席" : "缺席";
  const securedTag = member.securedOnly ? "，仅有财产担保" : "";
  return `${member.name}（${attendance}${securedTag}，计入金额 ${formatVotingAmount(member.unsecuredAmount)} 元）`;
}

type VotingBasisListCopy = {
  describe: typeof describeDualVotingBases;
  attendanceSummary: (eligible: number, attended: number, securedOnly: number, absent: number) => string;
  headcount: (count: number) => string;
  amount: (count: number) => string;
  labelSeparator: string;
  member: (member: VotingBasisMember) => string;
  memberSeparator: string;
};

export const votingBasisListZh: VotingBasisListCopy = {
  describe: describeDualVotingBases,
  attendanceSummary: (eligible, attended, securedOnly, absent) =>
    `（本议题应出席 ${eligible} 人，有效出席 ${attended} 人${securedOnly > 0 ? `，其中含仅有财产担保债权人 ${securedOnly} 人` : ""}，缺席 ${absent} 人）`,
  headcount: (count) => `人数基数明细（${count} 人）`,
  amount: (count) => `金额基数明细（${count} 人）`,
  labelSeparator: "：",
  member: formatVotingBasisMemberText,
  memberSeparator: "；",
};

export function formatVotingBasisList(
  kind: "headcount" | "amount",
  members: readonly VotingBasisMember[],
  copy = votingBasisListZh,
  markdown = false,
): string {
  const label = copy[kind](members.length);
  return `${markdown ? `**${label}**` : label}${copy.labelSeparator}${members.map(copy.member).join(copy.memberSeparator)}`;
}

export const votingDetailsZh = {
  matterType: (evaluation: Pick<Article64Evaluation, "matterType" | "matterTypeIsLegacyDefault" | "matterTypeLabel">) =>
    evaluation.matterTypeLabel,
  countCondition: (evaluation: Pick<Article64Evaluation, "totalAttendees" | "approveCount" | "countPercentText" | "countPassed" | "countConditionText">) =>
    evaluation.countConditionText,
  weightCondition: (evaluation: Pick<Article64Evaluation, "totalUnsecuredWeight" | "approveWeight" | "weightPercentText" | "requiredWeightLabel" | "weightPassed" | "weightConditionText">) =>
    evaluation.weightConditionText,
  weightBases: VOTING_WEIGHT_BASIS_LABELS,
};

export const resolutionNoticeZh = {
  title: (meeting: string) => `${meeting}会议决议公告`,
  attendanceHeading: "一、会议召开及法定出席情况",
  resultsHeading: "二、议题表决结果与法定判定",
  meetingName: "会议名称",
  scheduled: "召开时间",
  dateSeparator: " 至 ",
  labelSeparator: "：",
  eligible: "应出席有表决权债权人人数（名册基数）",
  attended: "有效出席有表决权债权人人数",
  absent: "缺席有表决权债权人人数",
  absentUnknown: "待核定（未提供名册应出席总人数）",
  people: (count: number) => `${count} 人`,
  amount: (amount: number) => `${formatVotingAmount(amount)} 元`,
  attendanceAmount: (amount: number, absent: boolean) =>
    `（代表无财产担保债权额 ${formatVotingAmount(amount)} 元${absent ? "，计入无财产担保债权总额分母" : ""}）`,
  totalAmount: "无财产担保债权总额（表决权总额）",
  excluded: "未计入无财产担保表决权基数说明",
  securedOnly: (count: number) =>
    `仅持有财产担保债权（未放弃优先受偿权）${count} 人（不计入无财产担保金额基数；依第 59 条第 3 款，在「其他」事项中计入人数基数，在「和解协议」「破产财产分配方案」事项中不计入人数基数）`,
  unapproved: (count: number) => `债权尚未核定且未经法院临时确定债权额 ${count} 人`,
  listSeparator: "；",
  amountBasisSummary: "债权额计票口径",
  amountBasisResult: "债权额口径",
  absentRuleTitle: "缺席与弃权口径",
  absentRule: ABSENT_AND_ABSTAIN_RULE_TEXT,
  noResults: "本次会议暂未产生正式表决议题记录。",
  item: (index: number, title: string) => `议题 ${index}：${title}`,
  standard: "适用标准",
  thresholds: RESOLUTION_THRESHOLD_LABELS,
  approvalOption: "赞成计票选项",
  quote: (label: string) => `「${label}」`,
  conclusion: "表决结论",
  tallyNotice: "计票说明",
  groupedVerdict: (grouped: ReorganizationGroupedSummary | undefined) => grouped?.summaryText ?? "待核定分组基准",
  groupLabels: REORG_VOTING_GROUP_LABELS,
  groupResults: REORG_GROUP_RESULT_LABELS,
  groupHeaders: "| 表决组 | 出席/缺席/总人数 | 赞成人数(%) | 赞成债权额/总额(%) | 本组判定 |",
  withPercent: (text: string | number, percent: string) => `${text}（${percent}）`,
  equityRule: "出资人组按赞成出资额达到核定出资额的三分之二判定。人数仅供参考。",
  verdict: (evaluation: Pick<Article64Evaluation, "basisInsufficient" | "passed">): string => evaluation.basisInsufficient ? "待核定基准"
    : evaluation.passed ? "表决通过（符合法定双过半）" : "未获通过（未达法定双过半）",
  matterType: "表决事项类型",
  abstained: (count: number, amount: number) => `弃权 ${count} 人（代表无财产担保债权额 ${formatVotingAmount(amount)} 元）`,
  unvoted: (count: number, amount: number) => `出席未投票 ${count} 人（代表无财产担保债权额 ${formatVotingAmount(amount)} 元）`,
  abstainSummary: "弃权与未投票统计",
  abstainNote: "（均计入人数及无财产担保债权总额分母，不计入赞成）",
  resultHeaders: "| 表决选项 | 人数 | 代表无财产担保债权额（元） |",
  closing: "特此公告。",
};

/**
 * 组装结构化 Markdown《会议决议公告》草稿，供管理人确认并发布到公告系统。
 * 严格不包含任何个人证件号、口令或专属链接。
 */
export function buildResolutionAnnouncementDraft(
  input: ResolutionAnnouncementDraftInput,
  {
    votingBasisList: basisCopy = votingBasisListZh,
    resolutionNotice: copy = resolutionNoticeZh,
    votingDetails: details = votingDetailsZh,
  } = {},
  formatTime = formatBeijingTime,
): {
  title: string;
  category: "resolution";
  body_markdown: string;
} {
  const scheduledText = formatTime(input.scheduledAt);
  const endedText = input.endedAt ? formatTime(input.endedAt) : null;
  const firstUnsecured = input.polls.find(
    (poll): poll is Extract<ResolutionAnnouncementPollSummary, { threshold: UnsecuredResolutionThreshold }> =>
      poll.threshold !== "reorganization_grouped",
  );
  const weightBasis: VotingWeightBasisKind = input.weightBasis
    ?? firstUnsecured?.evaluation.weightBasis
    ?? (input.totalUnsecuredWeight > 0 ? "case_approved" : "unapproved_statutory");
  const eligibleTotalCount = input.eligibleTotalCount !== undefined
    ? Math.max(0, Math.floor(toSafeNonNegative(input.eligibleTotalCount)))
    : undefined;
  const absentCount = input.absentCount !== undefined
    ? Math.max(0, Math.floor(toSafeNonNegative(input.absentCount)))
    : eligibleTotalCount !== undefined
      ? Math.max(0, eligibleTotalCount - Math.max(0, Math.floor(toSafeNonNegative(input.totalAttendees))))
      : undefined;
  const attendedUnsecuredWeight = input.attendedUnsecuredWeight !== undefined
    ? toSafeNonNegative(input.attendedUnsecuredWeight)
    : undefined;
  const absentUnsecuredWeight = input.absentUnsecuredWeight !== undefined
    ? toSafeNonNegative(input.absentUnsecuredWeight)
    : attendedUnsecuredWeight !== undefined
      ? fixed4ToNumber(
        scaleFixed4(input.totalUnsecuredWeight) > scaleFixed4(attendedUnsecuredWeight)
          ? scaleFixed4(input.totalUnsecuredWeight) - scaleFixed4(attendedUnsecuredWeight)
          : 0n,
      )
      : undefined;
  const securedOnlyCount = Math.max(0, Math.floor(toSafeNonNegative(
    input.securedOnlyCount ?? firstUnsecured?.evaluation.securedOnlyCount ?? 0,
  )));
  const unapprovedCount = Math.max(0, Math.floor(toSafeNonNegative(
    input.unapprovedCount ?? firstUnsecured?.evaluation.unapprovedCount ?? 0,
  )));
  const title = copy.title(input.meetingTitle);
  const labeled = (label: string, value: string) => `- **${label}**${copy.labelSeparator}${value}`;
  const lines: string[] = [
    `# ${title}`,
    "",
    `## ${copy.attendanceHeading}`,
    "",
    labeled(copy.meetingName, input.meetingTitle),
    labeled(copy.scheduled, scheduledText + (endedText ? copy.dateSeparator + endedText : "")),
  ];
  if (!input.polls.length || firstUnsecured) {
    if (eligibleTotalCount !== undefined) {
      lines.push(labeled(copy.eligible, copy.people(eligibleTotalCount)));
    }
    lines.push(
      labeled(copy.attended, copy.people(input.totalAttendees)
        + (attendedUnsecuredWeight !== undefined ? copy.attendanceAmount(attendedUnsecuredWeight, false) : "")),
    );
    lines.push(
      labeled(copy.absent, absentCount !== undefined
        ? copy.people(absentCount) + (absentUnsecuredWeight !== undefined ? copy.attendanceAmount(absentUnsecuredWeight, true) : "")
        : copy.absentUnknown),
    );
    lines.push(labeled(copy.totalAmount, copy.amount(input.totalUnsecuredWeight)));
    if (securedOnlyCount > 0 || unapprovedCount > 0) {
      const excluded: string[] = [];
      if (securedOnlyCount > 0) {
        excluded.push(copy.securedOnly(securedOnlyCount));
      }
      if (unapprovedCount > 0) excluded.push(copy.unapproved(unapprovedCount));
      lines.push(labeled(copy.excluded, excluded.join(copy.listSeparator)));
    }
    lines.push(labeled(copy.amountBasisSummary, details.weightBases[weightBasis]));
    lines.push(labeled(copy.absentRuleTitle, copy.absentRule));
  }
  lines.push("", `## ${copy.resultsHeading}`, "");

  if (!input.polls.length) {
    lines.push(copy.noResults);
  } else {
    input.polls.forEach((poll, index) => {
      lines.push(`### ${copy.item(index + 1, poll.title)}`, "");
      lines.push(labeled(copy.standard, copy.thresholds[poll.threshold]));
      lines.push(labeled(copy.approvalOption, copy.quote(poll.approveOptionLabel)));
      if (poll.tallyNotice) lines.push(labeled(copy.tallyNotice, poll.tallyNotice));
      if (poll.threshold === "reorganization_grouped") {
        const grouped = poll.reorganizationGroups;
        lines.push(labeled(copy.conclusion, copy.groupedVerdict(grouped)), "");
        if (grouped?.groups.length) {
          lines.push(copy.groupHeaders, "| --- | --- | --- | --- | --- |");
          for (const group of grouped.groups) {
            const groupAbsent = group.totalMembers !== undefined
              ? Math.max(0, group.totalMembers - group.totalAttendees)
              : "—";
            const amounts = `${formatVotingAmount(group.approveAmount)} / ${formatVotingAmount(group.totalAmount)}`;
            lines.push(`| ${copy.groupLabels[group.key]} | ${group.totalAttendees}/${groupAbsent}/${group.totalMembers ?? "—"} | ${copy.withPercent(group.approveCount, group.countPercentText)} | ${copy.withPercent(amounts, group.amountPercentText)} | ${copy.groupResults[group.status]} |`);
          }
          lines.push("");
          if (grouped.groups.some(({ key }) => key === "equity")) {
            lines.push(copy.equityRule, "");
          }
        }
        return;
      }
      lines.push(labeled(copy.matterType, details.matterType(poll.evaluation)));
      const { headcountBasisText, amountBasisText } = basisCopy === votingBasisListZh
        ? poll.evaluation
        : basisCopy.describe(poll.evaluation.matterType);
      lines.push(
        `- **${headcountBasisText}**`
        + (poll.evaluation.eligibleTotalCount !== undefined
          ? basisCopy.attendanceSummary(poll.evaluation.eligibleTotalCount, poll.evaluation.totalAttendees,
            poll.evaluation.securedOnlyInHeadcountCount, poll.evaluation.absentCount ?? 0)
          : ""),
      );
      if (poll.evaluation.headcountBasisMembers.length > 0) {
        lines.push(
          `- ${formatVotingBasisList("headcount", poll.evaluation.headcountBasisMembers, basisCopy, true)}`,
        );
      }
      lines.push(`- **${amountBasisText}**`);
      if (poll.evaluation.amountBasisMembers.length > 0) {
        lines.push(
          `- ${formatVotingBasisList("amount", poll.evaluation.amountBasisMembers, basisCopy, true)}`,
        );
      }
      lines.push(`- **${details.countCondition(poll.evaluation)}**`);
      lines.push(`- **${details.weightCondition(poll.evaluation)}**`);
      lines.push(labeled(copy.amountBasisResult, details === votingDetailsZh
        ? poll.evaluation.weightBasisLabel : details.weightBases[poll.evaluation.weightBasis]));
      if (poll.evaluation.abstainCount > 0 || poll.evaluation.unvotedAttendeeCount > 0) {
        const parts: string[] = [];
        if (poll.evaluation.abstainCount > 0) {
          parts.push(copy.abstained(poll.evaluation.abstainCount, poll.evaluation.abstainWeight));
        }
        if (poll.evaluation.unvotedAttendeeCount > 0) {
          parts.push(copy.unvoted(poll.evaluation.unvotedAttendeeCount, poll.evaluation.unvotedAttendeeWeight));
        }
        lines.push(labeled(copy.abstainSummary, parts.join(copy.listSeparator) + copy.abstainNote));
      }
      lines.push(labeled(copy.conclusion, `**${copy.verdict(poll.evaluation)}**`));
      lines.push("");
      lines.push(copy.resultHeaders);
      lines.push("| --- | --- | --- |");
      for (const option of poll.results) {
        lines.push(`| ${option.label.replaceAll("|", "\\|")} | ${option.count} | ${formatVotingAmount(option.weight)} |`);
      }
      lines.push("");
    });
  }

  lines.push(copy.closing);

  return {
    title: title.slice(0, 200),
    category: "resolution",
    body_markdown: lines.join("\n"),
  };
}
