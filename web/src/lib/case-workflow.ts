import type { CreditorCaseProgress } from "@surreal-ck/shared/creditor-announcements";

/** 破产案件办理的固定顺序；每一步对应一个已有的操作入口。 */
export type CaseStepKey = "roster" | "announce" | "collect" | "review" | "meeting";
export type CaseStepAction = "import" | "announcements" | "tokens" | "reconcile" | "interest" | "meeting";
export type CaseStepState = "done" | "current" | "todo";

export type CaseStep = {
  key: CaseStepKey;
  title: string;
  /** 状态数字的简短说明，例如「6 位债权人」。 */
  metric: string;
  state: CaseStepState;
  primary: { action: CaseStepAction; label: string };
  secondary?: { action: CaseStepAction; label: string };
  /** 当前步骤给出的下一步建议。 */
  hint: string;
};

type StepDraft = Omit<CaseStep, "state"> & { done: boolean };

export function caseWorkflowSteps(progress: CreditorCaseProgress): CaseStep[] {
  const drafts: StepDraft[] = [
    {
      key: "roster",
      title: "导入债权人名册",
      metric: progress.rosterSize > 0 ? `${progress.rosterSize} 位债权人` : "尚未导入",
      done: progress.rosterSize > 0,
      primary: { action: "import", label: progress.rosterSize > 0 ? "补充导入" : "导入名册" },
      hint: "先导入名册和企业账面：填报链接按名册中的已知债权人签发，审查时将申报与账面核对。",
    },
    {
      key: "announce",
      title: "发布受理公告",
      metric: progress.publishedAnnouncements > 0
        ? `${progress.publishedAnnouncements} 份 · 截止 ${progress.latestFilingDeadline ?? "待定"}`
        : "尚未发布",
      done: progress.publishedAnnouncements > 0,
      primary: { action: "announcements", label: progress.publishedAnnouncements > 0 ? "管理公告" : "起草公告" },
      hint: "发布受理及债权申报公告，写明申报期限与第一次债权人会议的时间、地点，债权人可免登录查看。",
    },
    {
      key: "collect",
      title: "签发链接 · 收集申报",
      metric: progress.needsInfo > 0
        ? `已提交 ${progress.externalSubmitted} 户 · 待补正 ${progress.needsInfo} 笔`
        : `已提交 ${progress.externalSubmitted} 户`,
      done: progress.externalSubmitted > 0 && progress.needsInfo === 0,
      primary: { action: "tokens", label: "签发填报链接" },
      hint: "为名册债权人签发专属填报链接，按截止日期催办未提交的债权人。",
    },
    {
      key: "review",
      title: "审查对账",
      metric: `待审查 ${progress.pendingDecision} 笔 · 已公布 ${progress.publishedDecisions} 笔`,
      done: progress.publishedDecisions > 0 && progress.pendingDecision === 0,
      primary: { action: "reconcile", label: "打开对账" },
      secondary: { action: "interest", label: "利息重算" },
      hint: "并排比对申报、账面与重算结果，给出审查结论并发起补正。",
    },
    {
      key: "meeting",
      title: "债权人会议",
      metric: progress.openRosterMeetingCount > 0
        ? `${progress.openRosterMeetingCount} 场开放中`
        : progress.rosterMeetingCount > 0 ? `已开 ${progress.rosterMeetingCount} 场` : "尚未安排",
      done: progress.rosterMeetingCount > 0 && progress.openRosterMeetingCount === 0,
      primary: { action: "meeting", label: progress.rosterMeetingCount > 0 ? "管理会议" : "安排会议" },
      hint: "按名册签发参会凭证，现场准入、表决并归档会议记录。",
    },
  ];
  const currentIndex = drafts.findIndex((step) => !step.done);
  return drafts.map(({ done, ...step }, index) => ({
    ...step,
    state: done ? "done" : index === currentIndex ? "current" : "todo",
  }));
}

/** 工作台 URL 上的步骤参数；未知值回落到第一步。 */
export const CASE_STEP_KEYS: readonly CaseStepKey[] = ["roster", "announce", "collect", "review", "meeting"];

export function parseCaseStep(value: string | null | undefined): CaseStepKey {
  return CASE_STEP_KEYS.find((key) => key === value) ?? "roster";
}

/** 首页步骤按钮跳到工作台的哪一步；利息重算属于审查对账步骤下的子视图。 */
export function caseActionTarget(action: Exclude<CaseStepAction, "meeting">): { step: CaseStepKey; view?: "interest" } {
  if (action === "import") return { step: "roster" };
  if (action === "announcements") return { step: "announce" };
  if (action === "tokens") return { step: "collect" };
  if (action === "interest") return { step: "review", view: "interest" };
  return { step: "review" };
}

export function casePagePath(base: string, target: { step: CaseStepKey; view?: "interest" }): string {
  const params = new URLSearchParams({ step: target.step });
  if (target.view) params.set("view", target.view);
  return `${base}?${params.toString()}`;
}
