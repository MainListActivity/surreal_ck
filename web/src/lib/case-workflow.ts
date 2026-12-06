import type { CreditorCaseProgress } from "@surreal-ck/shared/creditor-announcements";
import { loadBankruptcyDeadlineFacts, type BankruptcyDeadlineFacts } from "@surreal-ck/shared/bankruptcy-deadlines";
import { loadBankruptcyCase, type BankruptcyCase, type CourtRulingType } from "./bankruptcy-case";
import { isReorgApproval, isReorgProcedure } from "./reorg-execution";
import { caseWorkflowZh, type CaseWorkflowMessages } from "./i18n/case-workflow.zh";
import type { SurrealConn } from "./surreal";

export const CASE_STEP_KEYS = [
  "case", "roster", "announce", "collect", "review", "claim-table", "meeting", "assets", "distribution", "payout", "outcome",
] as const;

export type CaseStepKey = (typeof CASE_STEP_KEYS)[number];
export type CaseStepView = "interest" | "tokens" | "observers";
export type CaseStepAction = "import" | "announcements" | "tokens" | "reconcile" | "interest" | "meeting"
  | "case" | "claim-table" | "assets" | "distribution" | "payout" | "outcome";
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

function legacySteps(progress: CreditorCaseProgress, copy: CaseWorkflowMessages): StepDraft[] {
  return [
    {
      key: "roster",
      title: copy.roster.title,
      metric: progress.rosterSize > 0 ? copy.rosterCount(progress.rosterSize) : copy.rosterEmpty,
      done: progress.rosterSize > 0,
      primary: { action: "import", label: progress.rosterSize > 0 ? copy.importMore : copy.importRoster },
      hint: copy.roster.hint,
    },
    {
      key: "announce",
      title: copy.announce.title,
      metric: progress.publishedAnnouncements > 0
        ? copy.announced(progress.publishedAnnouncements, progress.latestFilingDeadline)
        : copy.announceEmpty,
      done: progress.publishedAnnouncements > 0,
      primary: { action: "announcements", label: progress.publishedAnnouncements > 0 ? copy.manageAnnouncements : copy.draftAnnouncement },
      hint: copy.announce.hint,
    },
    {
      key: "collect",
      title: copy.collect.title,
      metric: copy.submitted(progress.externalSubmitted, progress.needsInfo),
      done: progress.externalSubmitted > 0 && progress.needsInfo === 0,
      primary: { action: "tokens", label: copy.issueLinks },
      hint: copy.collect.hint,
    },
    {
      key: "review",
      title: copy.review.title,
      metric: copy.reviewCounts(progress.pendingDecision, progress.publishedDecisions),
      done: progress.publishedDecisions > 0 && progress.pendingDecision === 0,
      primary: { action: "reconcile", label: copy.openReconcile },
      secondary: { action: "interest", label: copy.recalculate },
      hint: copy.review.hint,
    },
    {
      key: "meeting",
      title: copy.meeting.title,
      metric: progress.openRosterMeetingCount > 0
        ? copy.openMeetings(progress.openRosterMeetingCount)
        : progress.rosterMeetingCount > 0 ? copy.heldMeetings(progress.rosterMeetingCount) : copy.meetingEmpty,
      done: progress.rosterMeetingCount > 0 && progress.openRosterMeetingCount === 0,
      primary: { action: "meeting", label: progress.rosterMeetingCount > 0 ? copy.manageMeetings : copy.scheduleMeeting },
      hint: copy.meeting.hint,
    },
  ];
}

type WorkflowCounts = {
  employees: number;
  publicized: number;
  openObjections: number;
  assets: number;
  resolvedAssets: number;
  pendingPayouts: number;
  batchItems: number;
};

export type CaseWorkflowDetails = WorkflowCounts & {
  caseRecord: BankruptcyCase | null;
  rulings: CourtRulingType[];
  deadlineFacts?: BankruptcyDeadlineFacts | null;
};

export async function loadCaseWorkflowDetails(conn: Pick<SurrealConn, "query">): Promise<CaseWorkflowDetails> {
  const [caseRecord, [counts], rulings, deadlineFacts] = await Promise.all([
    loadBankruptcyCase(conn),
    conn.query<WorkflowCounts>(`RETURN [{
      employees: (SELECT VALUE count() FROM employee_claim GROUP ALL)[0] ?? 0,
      publicized: (SELECT VALUE count() FROM employee_claim WHERE publicity_status != 'draft' GROUP ALL)[0] ?? 0,
      openObjections: (SELECT VALUE count() FROM claim_objection WHERE status INSIDE ['pending', 'litigation_pending'] GROUP ALL)[0] ?? 0,
      assets: (SELECT VALUE count() FROM estate_asset GROUP ALL)[0] ?? 0,
      resolvedAssets: (SELECT VALUE count() FROM estate_asset WHERE status INSIDE ['realized', 'uncollectible'] GROUP ALL)[0] ?? 0,
      pendingPayouts: (SELECT VALUE count() FROM distribution_batch_item WHERE allocated_amount > 0 AND payout_status = 'pending' GROUP ALL)[0] ?? 0,
      batchItems: (SELECT VALUE count() FROM distribution_batch_item GROUP ALL)[0] ?? 0
    }];`),
    conn.query<{ ruling_type: CourtRulingType }>("SELECT ruling_type FROM court_ruling GROUP BY ruling_type;"),
    loadBankruptcyDeadlineFacts(conn),
  ]);
  return {
    caseRecord,
    employees: counts?.employees ?? 0,
    publicized: counts?.publicized ?? 0,
    openObjections: counts?.openObjections ?? 0,
    assets: counts?.assets ?? 0,
    resolvedAssets: counts?.resolvedAssets ?? 0,
    pendingPayouts: counts?.pendingPayouts ?? 0,
    batchItems: counts?.batchItems ?? 0,
    rulings: rulings.map(({ ruling_type }) => ruling_type),
    deadlineFacts,
  };
}

function procedureSteps(progress: CreditorCaseProgress, details: CaseWorkflowDetails, legacy: StepDraft[]): StepDraft[] {
  const record = details.caseRecord;
  if (!record) return legacy;
  const [roster, announce, collect, review, meeting] = legacy as [StepDraft, StepDraft, StepDraft, StepDraft, StepDraft];
  const liquidation = record.procedure_type === "liquidation";
  const conciliation = record.procedure_type === "conciliation";
  const hasRuling = (...types: CourtRulingType[]) => types.some((type) => details.rulings.includes(type));
  const approval = conciliation ? hasRuling("conciliation_approval") : hasRuling("reorg_approval", "reorg_cramdown");
  const distributionApproved = hasRuling("distribution_approval");
  const filed = record.case_number && record.acceptance_date;
  const registry: StepDraft = {
    ...roster,
    title: liquidation ? "建案主档 · 名册与职工公示" : "名册账面 · 职工公示（第48条）",
    metric: `${progress.rosterSize} 户名册 · 职工已公示 ${details.publicized}/${details.employees} 笔`,
    done: Boolean(!liquidation || filed) && roster.done && details.publicized === details.employees,
    hint: "登记案件主档、导入名册和账面，并维护免申报职工债权公示清单。",
  };
  const assets: StepDraft = {
    key: "assets",
    title: liquidation ? "财产变价 · 费用与管理人报酬" : "债务人财产与担保物台账",
    metric: `已处理 ${details.resolvedAssets}/${details.assets} 项财产`,
    done: details.assets > 0 && (!liquidation || details.resolvedAssets === details.assets),
    primary: { action: "assets", label: "管理财产与费用" },
    hint: "逐项登记评估、变现净额和担保物标签，同步维护破产费用、共益债务与管理人报酬。",
  };
  const common: StepDraft[] = [
    registry,
    {
      ...announce,
      title: "受理公告与申报",
      metric: `${announce.metric} · 已申报 ${progress.externalSubmitted} 户`,
      done: announce.done && collect.done,
      secondary: collect.primary,
      hint: "发布受理与申报公告，签发填报链接并跟进申报及补正。",
    },
    { ...review, title: "子项审定与止息重算" },
    {
      key: "claim-table",
      title: "债权表互查 · 异议与无异议裁定",
      metric: `${details.openObjections} 笔异议或诉讼未决`,
      done: details.openObjections === 0 && hasRuling("claims_confirmation"),
      primary: { action: "claim-table", label: "处理异议与裁定" },
      hint: "公布审查结论，处理债权表异议；收到法院裁定后登记并锁定所列无异议债权。",
    },
  ];

  if (liquidation) {
    return [
      ...common,
      {
        ...meeting,
        title: "债权人会议（第64条）",
        done: distributionApproved || (meeting.done && !record.procedure_conversions?.length),
        hint: "一般决议须出席的有表决权债权人过半数同意，且同意债权额占无财产担保债权总额二分之一以上。",
      },
      assets,
      {
        key: "distribution",
        title: "破产财产分配方案与法院裁定",
        metric: distributionApproved ? "已登记认可裁定" : "待登记认可裁定",
        done: distributionApproved,
        primary: { action: "distribution", label: "测算分配方案" },
        hint: "核对清偿顺位、担保溢价回流和待提存额，登记法院认可裁定后生成执行批次。",
      },
      {
        key: "payout",
        title: "收款账户 · 代发 · 提存与结案",
        metric: details.batchItems ? `待执行 ${details.pendingPayouts} 行` : "尚无执行批次",
        done: hasRuling("closure") && details.pendingPayouts === 0,
        primary: { action: "payout", label: "管理分配执行" },
        hint: "导出网银代发和法定提存清单，登记执行回单及法院终结裁定。",
      },
      {
        key: "outcome",
        title: "结案与电子卷宗归档",
        metric: hasRuling("closure") ? "已登记终结裁定" : "待登记终结裁定",
        done: hasRuling("closure"),
        primary: { action: "outcome", label: "汇总全案卷宗" },
        hint: "汇总案件材料、履行记录与执行回单，导出全案工作报告及电子卷宗目录。",
      },
    ];
  }

  return [
    {
      key: "case",
      title: conciliation ? "建案主档与和解裁定" : "建案主档与重整期限",
      metric: conciliation ? record.case_number ?? "待登记案号" : record.reorg_plan_deadline ?? "待登记草案期限",
      done: Boolean(filed && (conciliation || record.reorg_plan_deadline)),
      primary: { action: "case", label: "办理案件主档" },
      hint: conciliation ? "登记案号、法院、受理日及和解程序相关裁定。" : "登记案号、裁定受理止息日与重整计划草案提交期限。",
    },
    ...common,
    assets,
    {
      ...meeting,
      title: conciliation ? "和解协议特别决议（第97条）" : "重整计划草案分组表决（第82/84条）",
      metric: approval ? "已登记法院认可或批准" : meeting.metric,
      done: approval,
      hint: conciliation
        ? "和解协议须出席的有表决权债权人过半数同意，且同意债权额占无财产担保债权总额三分之二以上。"
        : "分别按担保、职工、税款、普通债权等法定组表决，同组出席债权人过半数且同意债权额占本组总额三分之二以上。",
    },
    {
      key: "outcome",
      title: conciliation ? "法院认可执行或转清算" : "法院批准执行或终止重整转清算",
      metric: approval ? "已登记法院裁定" : "待登记法院裁定",
      done: approval,
      primary: { action: "outcome", label: "登记裁定与程序结果" },
      hint: "按法院裁定登记执行结果。收到终止程序并宣告破产裁定时，可直接衔接清算。",
    },
    ...(isReorgProcedure(record.procedure_type) && details.rulings.some(isReorgApproval) ? [{
      key: "distribution",
      title: "重整清偿分期",
      metric: "已生效计划",
      done: false,
      primary: { action: "distribution", label: "管理清偿分期" },
      hint: "按法院批准的重整计划登记各组别、各期应清偿额及实付金额。",
    }, {
      key: "payout",
      title: "重整履约监督",
      metric: "已生效计划",
      done: false,
      primary: { action: "payout", label: "监督履约" },
      hint: "跟进投资款到位、分期履约和违约情况，登记监督期报告。",
    }] satisfies StepDraft[] : []),
  ];
}

export function caseWorkflowSteps(progress: CreditorCaseProgress, details?: CaseWorkflowDetails, copy = caseWorkflowZh): CaseStep[] {
  const legacy = legacySteps(progress, copy);
  const drafts = details ? procedureSteps(progress, details, legacy) : legacy;
  const currentIndex = drafts.findIndex((step) => !step.done);
  return drafts.map(({ done, ...step }, index) => ({
    ...step,
    state: done ? "done" : index === currentIndex ? "current" : "todo",
  }));
}

export function parseCaseStep(value: string | null | undefined): CaseStepKey {
  return CASE_STEP_KEYS.find((key) => key === value) ?? "roster";
}

export function resolveCaseStep(steps: readonly CaseStep[], requested: CaseStepKey | null): CaseStepKey {
  if (requested && steps.some(({ key }) => key === requested)) return requested;
  if (requested === "collect" && steps.some(({ key }) => key === "announce")) return "announce";
  return steps[0]?.key ?? requested ?? "roster";
}

export function caseActionTarget(action: Exclude<CaseStepAction, "meeting">): { step: CaseStepKey; view?: CaseStepView } {
  if (action === "import") return { step: "roster" };
  if (action === "announcements") return { step: "announce" };
  if (action === "tokens") return { step: "collect" };
  if (action === "interest") return { step: "review", view: "interest" };
  if (action === "reconcile") return { step: "review" };
  return { step: action };
}

export function casePagePath(base: string, target: { step: CaseStepKey; view?: CaseStepView }): string {
  const params = new URLSearchParams({ step: target.step });
  if (target.view) params.set("view", target.view);
  return `${base}?${params.toString()}`;
}
