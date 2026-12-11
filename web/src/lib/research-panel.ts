/**
 * RR-012 人工检索 panel 的纯逻辑状态机（UI 框架无关，单测覆盖）。
 *
 * 一个 panel 会话对应一个 research_session：展示 query / resourceType、
 * 维护手动粘贴的证据篮与资源草稿、驱动 SSE 保存动作的进度状态，
 * 保存失败时完整保留草稿与证据（V1 没有重试队列，用户改完再点保存）。
 * 同一会话可保存多个资源；完成检索 = finishAction（置 completed + resume workflow）。
 */
import {
  validateResearchSaveRequest,
  type ResearchSaveEvent,
  type ResearchSaveStage,
  type ResourceEvidenceDTO,
} from "@surreal-ck/shared";

export type ResearchPanelContext = {
  sessionId: string;
  /** 来自 manual-research suspend 的 run；proactive 检索时为空，完成后不 resume。 */
  runId?: string;
  query: string;
  resourceType: string;
  /** 挂载资源面板时当前选中的业务记录；为空时资源仅保存到共享资源库。 */
  recordId?: string;
};

export type EvidenceInput = {
  text: string;
  sourceUrl?: string;
  sourceTitle?: string;
};

export type ResearchDraftFields = {
  resourceType: string;
  title: string;
  summary: string;
  sourceUrl: string;
  sourceTitle: string;
  tags: string[];
};

// verifying：SSE 中断后按 saveId 查回核对（2026-12-11 老板批准方案）——
// 查到行即收尾，查不到安全重发，持续查不到保持核对中并给手动重试。绝不自动重发。
export type ResearchSaveProgress = "idle" | ResearchSaveStage | "verifying";

export type RelatedResourceSummary = {
  linkId: string;
  resourceId: string;
  title: string;
  summary: string;
  sourceUrl?: string;
};

export type ResearchPanelState = {
  context: ResearchPanelContext;
  evidence: ResourceEvidenceDTO[];
  draft: ResearchDraftFields;
  saveProgress: ResearchSaveProgress;
  saveError: { stage: ResearchSaveStage | "transport" | "association"; message: string } | null;
  /** 核对持续失败（网络/服务端 5xx）：保持核对中，给用户手动重试按钮。 */
  verifyStalled: boolean;
  /** 核对结论「确认未保存」：可安全重试（草稿证据原样保留）。 */
  verifyNotSaved: boolean;
  savedResourceIds: string[];
  associatedResourceIds: string[];
  relatedResources: RelatedResourceSummary[];
  associationError: string | null;
  canSave: boolean;
  canFinish: boolean;
  finishing: boolean;
  finished: boolean;
  finishError: string | null;
};

export type ResearchPanelOptions = {
  context: ResearchPanelContext;
  /** SSE 保存动作（research-save-client.save）。 */
  saveAction: (request: unknown, onEvent: (event: ResearchSaveEvent) => void) => Promise<void>;
  /** 断线查回（save-status 端点）；缺省时退化为原 transport 报错行为。 */
  statusAction?: (saveId: string) => Promise<{ exists: boolean; resourceId?: string }>;
  /** 核对轮询退避序列（毫秒），默认 1/2/4/8/16s 共 5 次。测试可注入空数组即刻失败。 */
  verifyBackoffMs?: number[];
  /** 浏览器当前 workspace session 上的资源关联动作。 */
  associationAction?: (input: { resourceId: string; recordId: string }) => Promise<void>;
  loadAssociationsAction?: (recordId: string) => Promise<RelatedResourceSummary[]>;
  unlinkAction?: (linkId: string) => Promise<void>;
  /** 完成检索：浏览器直连置 research_session completed，并（有 runId 时）resume workflow。 */
  finishAction?: (input: { sessionId: string; runId?: string; resourceIds: string[] }) => Promise<void>;
  now?: () => string;
  onChange?: (state: ResearchPanelState) => void;
};

export type ResearchPanelSession = {
  snapshot(): ResearchPanelState;
  addEvidence(input: EvidenceInput): void;
  removeEvidence(order: number): void;
  updateDraft(patch: Partial<ResearchDraftFields>): void;
  save(): Promise<void>;
  /** 核对停滞后的手动重试（仅 verifyStalled 时有意义）。 */
  retryVerification(): Promise<void>;
  loadAssociations(): Promise<void>;
  unlink(linkId: string): Promise<void>;
  finish(): Promise<void>;
};

function emptyDraft(resourceType: string): ResearchDraftFields {
  return { resourceType, title: "", summary: "", sourceUrl: "", sourceTitle: "", tags: [] };
}

export function createResearchPanelSession(options: ResearchPanelOptions): ResearchPanelSession {
  const now = options.now ?? (() => new Date().toISOString());

  let evidence: ResourceEvidenceDTO[] = [];
  let draft = emptyDraft(options.context.resourceType);
  let saveProgress: ResearchSaveProgress = "idle";
  let saveError: ResearchPanelState["saveError"] = null;
  let savedResourceIds: string[] = [];
  let associatedResourceIds: string[] = [];
  let relatedResources: RelatedResourceSummary[] = [];
  let associationError: string | null = null;
  let finishing = false;
  let finished = false;
  let finishError: string | null = null;
  let verifyStalled = false;
  let verifyNotSaved = false;
  // saveId 幂等键：mint 时的内容指纹钉住——改内容才换键（批准方案语义）；
  // 同一份草稿的重试永远同键，服务端 INSERT ON DUPLICATE 不产生第二行。
  let currentSaveId: string | null = null;
  let mintedFingerprint: string | null = null;
  let verifyGeneration = 0;

  function snapshot(): ResearchPanelState {
    return {
      context: { ...options.context },
      evidence: evidence.map((item) => ({ ...item })),
      draft: { ...draft, tags: [...draft.tags] },
      saveProgress,
      saveError: saveError ? { ...saveError } : null,
      savedResourceIds: [...savedResourceIds],
      associatedResourceIds: [...associatedResourceIds],
      relatedResources: relatedResources.map((item) => ({ ...item })),
      associationError,
      verifyStalled,
      verifyNotSaved,
      canSave: saveProgress === "idle" && !finishing && !finished && evidence.length > 0,
      canFinish: saveProgress === "idle" && !finishing && !finished && savedResourceIds.length > 0,
      finishing,
      finished,
      finishError,
    };
  }

  function emit(): void {
    options.onChange?.(snapshot());
  }

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  function settleSaved(): void {
    // 本资源已落库：清空草稿与证据篮，准备同一会话的下一个资源
    evidence = [];
    draft = emptyDraft(options.context.resourceType);
    verifyStalled = false;
    verifyNotSaved = false;
  }

  /** 断线查回：查到行→按已保存收尾；确认无行→标记可安全重试；查询持续失败→停滞给手动重试。 */
  async function verifyLoop(saveId: string): Promise<void> {
    if (!options.statusAction) {
      // 无查回能力（旧客户端装配）：退化为原 transport 报错，草稿保留
      saveProgress = "idle";
      saveError = { stage: "transport", message: "连接中断，保存结果未知；请确认是否已保存后再重试" };
      emit();
      return;
    }
    const generation = ++verifyGeneration;
    const backoff = options.verifyBackoffMs ?? [1000, 2000, 4000, 8000, 16000];
    let confirmedAbsent = false;
    let settled = false;
    for (let attempt = 0; attempt <= backoff.length; attempt++) {
      if (attempt > 0) await sleep(backoff[attempt - 1]);
      if (generation !== verifyGeneration) return; // 新一轮核对已接管
      try {
        const status = await options.statusAction(saveId);
        if (generation !== verifyGeneration) return;
        if (status.exists && status.resourceId) {
          savedResourceIds = [...savedResourceIds, status.resourceId];
          settleSaved();
          settled = true;
          saveProgress = "idle";
          emit();
          return;
        }
        // 服务端明确应答不存在＝确认未保存（一次权威应答即足够，不反复敲）
        confirmedAbsent = true;
        break;
      } catch {
        // 查询本身失败：继续退避
      }
    }
    if (settled) return;
    if (confirmedAbsent) {
      // 查不到行＝写入未发生，同 saveId 重发安全（服务端幂等兜底）
      saveProgress = "idle";
      verifyNotSaved = true;
      saveError = { stage: "transport", message: "连接中断，已确认未保存。草稿与证据已保留，可直接重新保存。" };
      emit();
      return;
    }
    // 查询持续失败：保持核对中语义，给用户手动重试按钮，绝不自动重发
    saveProgress = "idle";
    verifyStalled = true;
    saveError = { stage: "transport", message: "连接中断，暂时无法核对是否已保存。请稍后点「重新核对」，确认前请勿重复保存。" };
    emit();
  }

  function contentFingerprint(): string {
    return JSON.stringify({ draft, evidence });
  }

  function mintSaveId(): string {
    const fingerprint = contentFingerprint();
    if (!currentSaveId || mintedFingerprint !== fingerprint) {
      currentSaveId = crypto.randomUUID();
      mintedFingerprint = fingerprint;
    }
    return currentSaveId;
  }

  function buildRequest(): unknown {
    return {
      sessionId: options.context.sessionId,
      saveId: mintSaveId(),
      draft: {
        resourceType: draft.resourceType,
        title: draft.title,
        summary: draft.summary,
        sourceUrl: draft.sourceUrl.trim() || undefined,
        sourceTitle: draft.sourceTitle.trim() || undefined,
        evidence,
        tags: draft.tags,
      },
    };
  }

  return {
    snapshot,

    addEvidence(input) {
      const text = input.text.trim();
      if (!text) return;
      evidence = [
        ...evidence,
        {
          text,
          sourceUrl: input.sourceUrl?.trim() || undefined,
          sourceTitle: input.sourceTitle?.trim() || undefined,
          capturedAt: now(),
          order: evidence.length,
        },
      ];
      emit();
    },

    removeEvidence(order) {
      evidence = evidence
        .filter((item) => item.order !== order)
        .map((item, index) => ({ ...item, order: index }));
      emit();
    },

    updateDraft(patch) {
      draft = { ...draft, ...patch, tags: patch.tags ? [...patch.tags] : draft.tags };
      emit();
    },

    async save() {
      if (saveProgress !== "idle" || finishing || finished) return;

      const request = buildRequest();
      const validation = validateResearchSaveRequest(request);
      if (!validation.ok) {
        const detail = validation.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
        saveError = { stage: "validating", message: detail };
        emit();
        return;
      }

      saveError = null;
      verifyStalled = false;
      verifyNotSaved = false;
      saveProgress = "validating";
      emit();

      let failed = false;
      let terminalEventSeen = false;
      let completedResourceId: string | null = null;
      let interrupted = false;
      try {
        await options.saveAction(request, (event) => {
          if (event.kind === "error") {
            failed = true;
            terminalEventSeen = true;
            saveError = { stage: event.stage, message: event.message };
            emit();
            return;
          }
          if (event.kind === "done") {
            terminalEventSeen = true;
            completedResourceId = event.resourceId;
            savedResourceIds = [...savedResourceIds, event.resourceId];
            settleSaved();
            emit();
            return;
          }
          if (event.kind === "validating" || event.kind === "embedding" || event.kind === "persisting") {
            saveProgress = event.kind === "embedding" ? "embedding" : event.kind;
            emit();
            return;
          }
          if (event.kind === "session-updated") {
            saveProgress = "session-updated";
            emit();
          }
        });
        if (!terminalEventSeen) interrupted = true;
        if (completedResourceId && options.context.recordId && options.associationAction) {
          try {
            await options.associationAction({
              resourceId: completedResourceId,
              recordId: options.context.recordId,
            });
            associatedResourceIds = [...associatedResourceIds, completedResourceId];
            if (options.loadAssociationsAction) {
              relatedResources = await options.loadAssociationsAction(options.context.recordId);
            }
          } catch (error) {
            failed = true;
            saveError = {
              stage: "association",
              message: error instanceof Error ? error.message : String(error),
            };
          }
        }
      } catch (error) {
        interrupted = true;
        if (terminalEventSeen || completedResourceId) {
          failed = true;
          saveError = {
            stage: "transport",
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }

      // SSE 中断（未收到 error/done 终态事件）：行可能已落库但确认未送达——
      // 绝不自动重发，进入「正在核对是否已保存」按 saveId 查回。
      if (interrupted && !terminalEventSeen && !completedResourceId) {
        saveError = null;
        saveProgress = "verifying";
        emit();
        await verifyLoop(validation.request.saveId as string);
        return;
      }

      // 失败时草稿与证据原样保留（failed 分支没有清空动作），可直接再次点保存
      void failed;
      saveProgress = "idle";
      emit();
    },

    async retryVerification() {
      if (!verifyStalled || !currentSaveId) return;
      verifyStalled = false;
      saveProgress = "verifying";
      emit();
      await verifyLoop(currentSaveId);
    },

    async loadAssociations() {
      if (!options.context.recordId || !options.loadAssociationsAction) return;
      associationError = null;
      try {
        relatedResources = await options.loadAssociationsAction(options.context.recordId);
      } catch (error) {
        associationError = error instanceof Error ? error.message : String(error);
      }
      emit();
    },

    async unlink(linkId) {
      if (!options.unlinkAction) return;
      associationError = null;
      try {
        await options.unlinkAction(linkId);
        relatedResources = relatedResources.filter((item) => item.linkId !== linkId);
      } catch (error) {
        associationError = error instanceof Error ? error.message : String(error);
      }
      emit();
    },

    async finish() {
      if (finishing || finished || saveProgress !== "idle" || savedResourceIds.length === 0) return;
      if (!options.finishAction) return;

      finishing = true;
      finishError = null;
      emit();
      try {
        await options.finishAction({
          sessionId: options.context.sessionId,
          runId: options.context.runId,
          resourceIds: [...savedResourceIds],
        });
        finished = true;
      } catch (error) {
        finishError = error instanceof Error ? error.message : String(error);
      }
      finishing = false;
      emit();
    },
  };
}
