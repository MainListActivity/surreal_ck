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

function procedureSteps(progress: CreditorCaseProgress, details: CaseWorkflowDetails, legacy: StepDraft[], procedure: CaseWorkflowMessages["procedure"]): StepDraft[] {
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
    title: liquidation ? procedure.registryLiquidation : procedure.registryOther,
    metric: `${progress.rosterSize}${procedure.rosterCountSeparator}${details.publicized}/${details.employees}${procedure.publishedEmployees}`,
    done: Boolean(!liquidation || filed) && roster.done && details.publicized === details.employees,
    hint: procedure.registryHint,
  };
  const assets: StepDraft = {
    key: "assets",
    title: liquidation ? procedure.assetLiquidation : procedure.assetOther,
    metric: `${procedure.assetsPrefix}${details.resolvedAssets}/${details.assets}${procedure.assetsSuffix}`,
    done: details.assets > 0 && (!liquidation || details.resolvedAssets === details.assets),
    primary: { action: "assets", label: procedure.manageAssets },
    hint: procedure.assetsHint,
  };
  const common: StepDraft[] = [
    registry,
    {
      ...announce,
      title: procedure.noticesAndFiling,
      metric: `${announce.metric}${procedure.filedPrefix}${progress.externalSubmitted}${procedure.filedSuffix}`,
      done: announce.done && collect.done,
      secondary: collect.primary,
      hint: procedure.noticesHint,
    },
    { ...review, title: procedure.reviewTitle },
    {
      key: "claim-table",
      title: procedure.scheduleTitle,
      metric: `${details.openObjections}${procedure.objectionsPending}`,
      done: details.openObjections === 0 && hasRuling("claims_confirmation"),
      primary: { action: "claim-table", label: procedure.handleObjections },
      hint: procedure.scheduleHint,
    },
  ];

  if (liquidation) {
    return [
      ...common,
      {
        ...meeting,
        title: procedure.liquidationMeeting,
        done: distributionApproved || (meeting.done && !record.procedure_conversions?.length),
        hint: procedure.liquidationMeetingHint,
      },
      assets,
      {
        key: "distribution",
        title: procedure.distributionTitle,
        metric: distributionApproved ? procedure.distributionApproved : procedure.distributionPending,
        done: distributionApproved,
        primary: { action: "distribution", label: procedure.calculateDistribution },
        hint: procedure.distributionHint,
      },
      {
        key: "payout",
        title: procedure.payoutTitle,
        metric: details.batchItems ? `${procedure.pendingPayoutsPrefix}${details.pendingPayouts}${procedure.pendingPayoutsSuffix}` : procedure.noBatch,
        done: hasRuling("closure") && details.pendingPayouts === 0,
        primary: { action: "payout", label: procedure.managePayouts },
        hint: procedure.payoutHint,
      },
      {
        key: "outcome",
        title: procedure.archiveTitle,
        metric: hasRuling("closure") ? procedure.closureRecorded : procedure.closurePending,
        done: hasRuling("closure"),
        primary: { action: "outcome", label: procedure.archiveAction },
        hint: procedure.archiveHint,
      },
    ];
  }

  return [
    {
      key: "case",
      title: conciliation ? procedure.conciliationCase : procedure.reorganizationCase,
      metric: conciliation ? record.case_number ?? procedure.caseNumberPending : record.reorg_plan_deadline ?? procedure.draftDeadlinePending,
      done: Boolean(filed && (conciliation || record.reorg_plan_deadline)),
      primary: { action: "case", label: procedure.openCase },
      hint: conciliation ? procedure.conciliationCaseHint : procedure.reorganizationCaseHint,
    },
    ...common,
    assets,
    {
      ...meeting,
      title: conciliation ? procedure.conciliationMeeting : procedure.reorganizationMeeting,
      metric: approval ? procedure.approvalRecorded : meeting.metric,
      done: approval,
      hint: conciliation
        ? procedure.conciliationMeetingHint
        : procedure.reorganizationMeetingHint,
    },
    {
      key: "outcome",
      title: conciliation ? procedure.conciliationOutcome : procedure.reorganizationOutcome,
      metric: approval ? procedure.courtOrderRecorded : procedure.courtOrderPending,
      done: approval,
      primary: { action: "outcome", label: procedure.recordCourtOutcome },
      hint: procedure.outcomeHint,
    },
    ...(isReorgProcedure(record.procedure_type) && details.rulings.some(isReorgApproval) ? [{
      key: "distribution",
      title: procedure.installments,
      metric: procedure.planInEffect,
      done: false,
      primary: { action: "distribution", label: procedure.manageInstallments },
      hint: procedure.installmentsHint,
    }, {
      key: "payout",
      title: procedure.supervision,
      metric: procedure.planInEffect,
      done: false,
      primary: { action: "payout", label: procedure.manageSupervision },
      hint: procedure.supervisionHint,
    }] satisfies StepDraft[] : []),
  ];
}

export function caseWorkflowSteps(progress: CreditorCaseProgress, details?: CaseWorkflowDetails, copy = caseWorkflowZh): CaseStep[] {
  const legacy = legacySteps(progress, copy);
  const drafts = details ? procedureSteps(progress, details, legacy, copy.procedure) : legacy;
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
