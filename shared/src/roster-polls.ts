import { formatBeijingTime } from "./date-format";

export type ResolutionThresholdKind = "ordinary" | "special";

export const RESOLUTION_THRESHOLD_LABELS: Record<ResolutionThresholdKind, string> = {
  ordinary: "一般决议（人数 > 50% 且债权额 ≥ 50%）",
  special: "重整计划 / 和解特别决议（人数 > 50% 且债权额 ≥ 2/3）",
};

export type Article64EvaluationInput = {
  threshold: ResolutionThresholdKind;
  approveCount: number;
  approveWeight: number;
  totalAttendees: number;
  totalUnsecuredWeight: number;
};

export type Article64Evaluation = {
  threshold: ResolutionThresholdKind;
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
  summaryText: string;
};

const EXACT_APPROVE_LABELS = new Set(["赞成", "同意", "通过", "赞成/通过"]);
const EXACT_APPROVE_KEYS = new Set(["approve", "yes", "agree", "pass"]);
const NEGATIVE_PREFIX = /^(?:不|反|弃|否)/u;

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

/** 按 1e-4 精度定点放大，避免 2/3 或 0.1+0.2 浮点误差破坏法定边界判定。 */
function scaleFixed4(value: number): bigint {
  return BigInt(Math.round(value * 10_000));
}

/**
 * 《企业破产法》第 64 条（及第 84/97 条特别决议）双过半实时判定纯函数。
 * - 一般决议：出席会议的有表决权债权人过半数（严格 > 50%），且所代表债权额占无财产担保债权总额半数以上（≥ 50%）。
 * - 特别决议（重整计划/和解）：出席人数过半（> 50%），且所代表债权额占总额三分之二以上（≥ 2/3）。
 */
export function evaluateBankruptcyArticle64(input: Article64EvaluationInput): Article64Evaluation {
  const approveCount = Math.max(0, Math.floor(toSafeNonNegative(input.approveCount)));
  const approveWeight = toSafeNonNegative(input.approveWeight);
  const totalAttendees = Math.max(0, Math.floor(toSafeNonNegative(input.totalAttendees)));
  const totalUnsecuredWeight = toSafeNonNegative(input.totalUnsecuredWeight);
  const basisInsufficient = totalAttendees <= 0 || totalUnsecuredWeight <= 0;

  const countRatio = totalAttendees > 0 ? approveCount / totalAttendees : 0;
  const weightRatio = totalUnsecuredWeight > 0 ? approveWeight / totalUnsecuredWeight : 0;

  // 人数须严格过半：approveCount * 2 > totalAttendees
  const countPassed = totalAttendees > 0 && approveCount * 2 > totalAttendees;

  const scaledApprove = scaleFixed4(approveWeight);
  const scaledTotal = scaleFixed4(totalUnsecuredWeight);
  const weightPassed = totalUnsecuredWeight > 0 && (
    input.threshold === "special"
      ? scaledApprove * 3n >= scaledTotal * 2n
      : scaledApprove * 2n >= scaledTotal
  );

  const passed = !basisInsufficient && countPassed && weightPassed;
  const requiredWeightLabel = input.threshold === "special" ? "≥ 2/3 (66.67%)" : "≥ 50%";
  const countPercentText = formatRatioPercent(approveCount, totalAttendees);
  const weightPercentText = formatRatioPercent(approveWeight, totalUnsecuredWeight);

  let summaryText: string;
  if (basisInsufficient) {
    summaryText = "待核定出席人数或无财产担保债权总额基准";
  } else if (passed) {
    summaryText = `双过半通过（人数 ${countPercentText} > 50%，债权额 ${weightPercentText} ${requiredWeightLabel}）`;
  } else {
    const reasons: string[] = [];
    if (!countPassed) reasons.push(`赞成人数 ${countPercentText} 未过半（需 > 50%）`);
    if (!weightPassed) reasons.push(`赞成债权额 ${weightPercentText} 未达 ${requiredWeightLabel}`);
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
    summaryText,
  };
}

export type ResolutionAnnouncementPollSummary = {
  title: string;
  threshold: ResolutionThresholdKind;
  approveOptionLabel: string;
  results: readonly { key: string; label: string; count: number; weight: number }[];
  evaluation: Article64Evaluation;
};

export type ResolutionAnnouncementDraftInput = {
  meetingTitle: string;
  scheduledAt: string;
  endedAt?: string;
  totalAttendees: number;
  totalUnsecuredWeight: number;
  polls: readonly ResolutionAnnouncementPollSummary[];
};

function formatAmount(value: number): string {
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(value);
}

/**
 * 组装结构化中文 Markdown《会议决议公告》草稿，供管理人确认并发布到公告系统。
 * 严格不包含任何个人证件号、口令或专属链接。
 */
export function buildResolutionAnnouncementDraft(input: ResolutionAnnouncementDraftInput): {
  title: string;
  category: "resolution";
  body_markdown: string;
} {
  const scheduledText = formatBeijingTime(input.scheduledAt);
  const endedText = input.endedAt ? formatBeijingTime(input.endedAt) : null;
  const lines: string[] = [
    `# ${input.meetingTitle}会议决议公告`,
    "",
    "## 一、会议召开及法定出席情况",
    "",
    `- **会议名称**：${input.meetingTitle}`,
    `- **召开时间（北京时间）**：${scheduledText}${endedText ? ` 至 ${endedText}` : ""}`,
    `- **有效出席有表决权债权人人数**：${input.totalAttendees} 人`,
    `- **核定无财产担保债权总额**：${formatAmount(input.totalUnsecuredWeight)}`,
    "",
    "## 二、议题表决结果与法定判定",
    "",
  ];

  if (!input.polls.length) {
    lines.push("本次会议暂未产生正式表决议题记录。");
  } else {
    input.polls.forEach((poll, index) => {
      const verdict = poll.evaluation.basisInsufficient
        ? "待核定基准"
        : poll.evaluation.passed
          ? "表决通过（符合法定双过半）"
          : "未获通过（未达法定双过半）";
      lines.push(`### 议题 ${index + 1}：${poll.title}`);
      lines.push("");
      lines.push(`- **适用标准**：${RESOLUTION_THRESHOLD_LABELS[poll.threshold]}`);
      lines.push(`- **赞成计票选项**：「${poll.approveOptionLabel}」`);
      lines.push(
        `- **双过半统计**：赞成人数 ${poll.evaluation.approveCount}/${poll.evaluation.totalAttendees} 人（${poll.evaluation.countPercentText}）；`
        + `赞成债权额 ${formatAmount(poll.evaluation.approveWeight)} / ${formatAmount(poll.evaluation.totalUnsecuredWeight)}（${poll.evaluation.weightPercentText}）`,
      );
      lines.push(`- **表决结论**：**${verdict}**`);
      lines.push("");
      lines.push("| 表决选项 | 人数 | 代表债权额 |");
      lines.push("| --- | --- | --- |");
      for (const option of poll.results) {
        lines.push(`| ${option.label} | ${option.count} | ${formatAmount(option.weight)} |`);
      }
      lines.push("");
    });
  }

  lines.push("特此公告。");

  return {
    title: `${input.meetingTitle}会议决议公告`.slice(0, 200),
    category: "resolution",
    body_markdown: lines.join("\n"),
  };
}
