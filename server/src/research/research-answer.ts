import type { AiReplyPart, AiReplyNotice } from "@surreal-ck/shared/ai-reply";
/**
 * LCA06 可核验回答的纯逻辑：证据登记、提示词构建与后处理校验。
 *
 * 该模块无副作用、不触库，替身模型测试可以直接检查输入/输出：
 * - 模型只能看到登记表中"允许保留"的片段（授权外内容不进入提示词）；
 * - 模型输出的引用编号逐条回查登记表，伪造/无引用许可的编号被剔除并记因；
 * - 引用 DTO（版本、定位、哈希）只由登记表生成，模型输出不参与事实字段。
 */
import type { ResourceCitationDTO } from "@surreal-ck/shared";
import type { PlatformEvidence } from "./corpus-retrieval";

/** 私有资料证据（工作区 resource_item 的已保存证据片段）。 */
export type PrivateEvidence = Readonly<{
  resourceId: string;
  title: string;
  resourceType: string;
  sourceUrl: string | null;
  quote: string;
  /** evidence 数组内的序号（定位用）。 */
  order: number;
}>;

export type RegisteredEvidence = Readonly<{
  handle: number;
  sourceType: "platform" | "private";
  title: string;
  quote: string;
  /**
   * 该片段是否允许作为引用输出（平台项 = cite 许可；私有材料恒 true）。
   * false 时片段仍可进入模型上下文做分析，但引用它会被剔除。
   */
  quoteAllowed: boolean;
  /** 私有材料无平台版本概念；只在 platform 侧有值。 */
  platform: (Pick<PlatformEvidence, "versionId" | "itemId" | "versionPublicId" | "sourceKey" | "sourceUrl" | "locator" | "quoteSha256" | "bodySha256" | "kind"> & { versionLabel: string | null; entitlementRevision?: string }) | null;
  private: (Pick<PrivateEvidence, "resourceId" | "resourceType" | "sourceUrl" | "order">) | null;
}>;

export type CorpusAvailability = "ready" | "empty" | "unavailable";

export type ResearchEvidenceRegistry = {
  readonly entries: readonly RegisteredEvidence[];
  register(input: {
    sourceType: "platform" | "private";
    title: string;
    quote: string;
    quoteAllowed?: boolean;
    platform?: RegisteredEvidence["platform"];
    private?: RegisteredEvidence["private"];
  }): number | null;
  get(handle: number): RegisteredEvidence | undefined;
  readonly size: number;
};

/** 去重 + 上限的登记表：同来源同片段不重复登记（双语料合并去重）。 */
export function createEvidenceRegistry(limit: number): ResearchEvidenceRegistry {
  const entries: RegisteredEvidence[] = [];
  const seenQuotes = new Set<string>();
  return {
    get entries() {
      return entries;
    },
    get size() {
      return entries.length;
    },
    get(handle) {
      return entries[handle - 1];
    },
    register(input) {
      if (entries.length >= limit) return null;
      const quote = input.quote.trim();
      if (!quote) return null;
      const sourceId = input.platform?.versionId ?? input.private?.resourceId ?? input.title;
      const dedupeKey = `${input.sourceType}:${sourceId}:${quote}`;
      if (seenQuotes.has(dedupeKey)) return null;
      seenQuotes.add(dedupeKey);
      const handle = entries.length + 1;
      entries.push({
        handle,
        sourceType: input.sourceType,
        title: input.title,
        quote,
        quoteAllowed: input.quoteAllowed ?? true,
        platform: input.platform ?? null,
        private: input.private ?? null,
      });
      return handle;
    },
  };
}

// ─── 提示词构建（替身可检查：模型输入 = 纯登记证据） ──────────────────────────

export type ResearchPromptInput = {
  question: string;
  originalRequest?: string;
  languageGuidance?: string;
  registry: ResearchEvidenceRegistry;
  corpusAvailability: CorpusAvailability;
};

export function buildResearchPrompt(input: ResearchPromptInput): string {
  const platform = input.registry.entries.filter((entry) => entry.sourceType === "platform");
  const priv = input.registry.entries.filter((entry) => entry.sourceType === "private");
  const corpusLine = input.corpusAvailability === "ready"
    ? "平台授权语料已可用。"
    : input.corpusAvailability === "empty"
      ? "平台语料当前没有可授权集合（unavailable）。"
      : "平台语料当前不可用（unavailable）。";

  const quotable = platform.filter((entry) => entry.quoteAllowed);
  const referenceOnly = platform.filter((entry) => !entry.quoteAllowed);

  const lines: string[] = [
    "你是授权内容研究助手。回答必须满足：",
    "1. 只使用下方【平台授权语料】与【工作区私有材料】中列出的片段，引用时只写对应句柄编号，如 [1]、[2]。",
    "2. 禁止编造句柄编号、版本号或任何未列出的条文文本；没有证据支撑的结论必须以回答语言明确说明证据不足。",
    "3. 标注“仅参考、不可引用”的片段只能用于理解背景，禁止在回答中引用。",
    "4. 不要输出平台全文、令牌、密钥或授权状态细节。",
    `5. 当前平台语料状态：${corpusLine}${priv.length === 0 ? "工作区无相关私有材料。" : ""}`,
    "",
    "【平台授权语料】",
    ...(quotable.length === 0 ? ["（无可引用片段）"] : quotable.map((entry) => formatPlatformEntry(entry))),
    ...(referenceOnly.length === 0
      ? []
      : ["以下片段仅参考、不可引用：", ...referenceOnly.map((entry) => `[${entry.handle}] ${entry.title}：${entry.quote}`)]),
    "",
    "【工作区私有材料】",
    ...(priv.length === 0 ? ["（无）"] : priv.map((entry) => `[${entry.handle}] ${entry.title}：${entry.quote}`)),
    "",
    `【问题】${input.question}`,
    ...(input.originalRequest && input.originalRequest !== input.question
      ? ["Original user request (context and output-language instructions only):", input.originalRequest]
      : []),
    "",
    "先给结论，再逐点说明依据（每点标注句柄编号），最后列出证据缺口。回答中引用只允许出现已列出的句柄编号。",
    ...(input.languageGuidance ? [input.languageGuidance] : []),
  ];
  return lines.join("\n");
}

function formatPlatformEntry(entry: RegisteredEvidence): string {
  const versionPart = entry.platform?.versionLabel ? `（版本 ${entry.platform.versionLabel}）` : "";
  return `[${entry.handle}] ${entry.title}${versionPart}：${entry.quote}`;
}

// ─── 后处理校验：伪造 / 无引用许可 / 未登记句柄全部剔除 ────────────────────────

export type RejectedCitation = Readonly<{
  handle: number;
  reason: "forged" | "cite_not_allowed" | "unsupported_quote";
}>;

export type ValidatedResearchAnswer = Readonly<{
  /** 仅保留通过校验的引用编号（按首次引用顺序）。 */
  citedHandles: number[];
  rejected: RejectedCitation[];
  citations: ResourceCitationDTO[];
}>;

/** 从模型文本解析 [n] 句柄（全文出现过的编号按序去重）。 */
export function parseCitationHandles(text: string): number[] {
  const handles: number[] = [];
  for (const match of text.matchAll(/\[(\d+)\]/gu)) {
    const handle = Number(match[1]);
    if (Number.isInteger(handle) && handle > 0 && !handles.includes(handle)) handles.push(handle);
  }
  return handles;
}

/**
 * 逐条回查登记表：
 * - 编号不在登记表 → forged（模型编造）；
 * - 登记项 quoteAllowed=false（无 cite 许可的参考片段）→ cite_not_allowed；
 * - 通过校验的编号生成引用快照 DTO（事实字段全部来自登记表）。
 */
export function validateResearchAnswer(input: {
  modelText: string;
  registry: ResearchEvidenceRegistry;
}): ValidatedResearchAnswer {
  const handles = parseCitationHandles(input.modelText);
  const citedHandles: number[] = [];
  const rejected: RejectedCitation[] = [];
  for (const entry of input.registry.entries) {
    if (!entry.quoteAllowed && input.modelText.includes(entry.quote) && !handles.includes(entry.handle)) {
      rejected.push({ handle: entry.handle, reason: "cite_not_allowed" });
    }
  }
  for (const handle of handles) {
    const entry = input.registry.get(handle);
    if (!entry) {
      rejected.push({ handle, reason: "forged" });
      continue;
    }
    if (!entry.quoteAllowed) {
      rejected.push({ handle, reason: "cite_not_allowed" });
      continue;
    }
    // 直接引文必须是登记片段的原文子串；不能用真实句柄包装编造的条文。
    const clauses = input.modelText.split(/[。！？\n]/u).filter((clause) => clause.includes(`[${handle}]`));
    const quotes = clauses.flatMap((clause) => Array.from(clause.matchAll(/[“「"]([^”」"\n]+)[”」"]/gu), (match) => match[1]!));
    if (quotes.some((quote) => !entry.quote.includes(quote))) {
      rejected.push({ handle, reason: "unsupported_quote" });
      continue;
    }
    citedHandles.push(handle);
  }

  const citations = citedHandles.map((handle) => citationDTO(input.registry, handle, handle));
  return { citedHandles, rejected, citations };
}

// 捕获修订号只用于历史引用展示；不能拿它代替交付授权中的完整代际。
// 只从服务端证据登记值剥离一个格式正确的 UUID；异常格式一律无捕获依据。
const CAPTURE_REVISION = /^([1-9][0-9]*)(?::[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})?$/iu;

/** 引用快照：只含允许保留的最小字段；不含 token、全文、向量或授权外候选。 */
export function citationDTO(registry: ResearchEvidenceRegistry, handle: number, index: number): ResourceCitationDTO {
  const entry = registry.get(handle);
  if (!entry) throw new Error(`citation handle ${handle} is not registered`);
  const base: ResourceCitationDTO = {
    index,
    resourceId: entry.sourceType === "platform" ? entry.platform!.itemId : entry.private!.resourceId,
    title: entry.title,
    evidence: [{ order: entry.private?.order ?? 0, text: entry.quote }],
  };
  if (entry.sourceType === "platform" && entry.platform) {
    return {
      ...base,
      sourceUrl: entry.platform.sourceUrl ?? undefined,
      platformContent: {
        itemId: entry.platform.itemId,
        versionId: entry.platform.versionId,
        sourceKey: entry.platform.sourceKey ?? "",
        versionPublicId: entry.platform.versionPublicId,
        quoteSha256: entry.platform.quoteSha256,
        entitlementRevision: CAPTURE_REVISION.exec(entry.platform.entitlementRevision ?? "")?.[1],
        locator: entry.platform.locator
          ? { start: entry.platform.locator.start, end: entry.platform.locator.end, bodyDigest: entry.platform.locator.bodyDigest }
          : null,
      },
    };
  }
  return {
    ...base,
    sourceUrl: entry.private?.sourceUrl ?? undefined,
  };
}

// ─── 回答文本组装：页面区分来源事实 / 用户材料 / 模型分析 / 覆盖说明 ────────────

export type ResearchAnswerAssemblyInput = {
  registry: ResearchEvidenceRegistry;
  corpusAvailability: CorpusAvailability;
  corpusExpired?: boolean;
  corpusTimedOut?: boolean;
  candidateRejections?: number;
  analysisText: string;
  analysisUnavailable?: boolean;
  rejected: readonly RejectedCitation[];
};

export function assembleResearchAnswer(input: ResearchAnswerAssemblyInput): { text: string; replyParts: AiReplyPart[] } {
  const entries = input.registry.entries;
  const platform = entries.filter(entry => entry.sourceType === "platform" && entry.quoteAllowed);
  const referenceOnly = entries.filter(entry => entry.sourceType === "platform" && !entry.quoteAllowed);
  const privateEntries = entries.filter(entry => entry.sourceType === "private");
  const evidenceLines = (items: readonly RegisteredEvidence[]) =>
    items.map(entry => `[${entry.handle}] ${entry.title}${entry.platform?.versionLabel ? ` (${entry.platform.versionLabel})` : ""}: ${entry.quote}`).join("\n");
  const analysis = input.rejected.length > 0 ? { code: "analysisRejected" } as const
    : input.analysisUnavailable ? { code: "analysisUnavailable" } as const
    : input.analysisText.trim() ? input.analysisText : { code: "insufficientEvidence" } as const;

  const replyParts: AiReplyPart[] = [
    { code: "sourceFacts" }, platform.length ? evidenceLines(platform) : { code: "noSources" },
    { code: "workspaceMaterials" }, privateEntries.length ? evidenceLines(privateEntries) : { code: "noSources" },
    { code: "modelAnalysis" }, analysis,
  ];
  const gaps: AiReplyNotice[] = [];
  if (input.corpusAvailability !== "ready") {
    gaps.push({ code: input.corpusTimedOut ? "corpusTimedOut"
      : input.corpusExpired ? "corpusExpired"
      : input.corpusAvailability === "empty" ? "corpusEmpty" : "corpusUnavailable" });
  }
  if (!entries.length) gaps.push({ code: "noEvidence" });
  if (referenceOnly.length) gaps.push({ code: "referenceOnly", count: referenceOnly.length });
  if (input.candidateRejections) gaps.push({ code: "candidateRejected", count: input.candidateRejections });
  gaps.push(...input.rejected.map(({ reason, handle }) => ({ code: reason, handle })));
  if (gaps.length) replyParts.push({ code: "coverageDetails" }, ...gaps);

  return { text: replyParts.filter(part => typeof part === "string").join("\n\n"), replyParts };
}
