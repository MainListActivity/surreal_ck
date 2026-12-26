import {
  IngestionBatchSchema,
  GetDataContractRequestSchema,
  GetDataContractResponseSchema,
  InspectBatchRequestSchema,
  InspectBatchResponseSchema,
  PublishBatchRequestSchema,
  PublishBatchResponseSchema,
  PublicLegalSearchRequestSchema,
  SearchContentResponseSchema,
  SearchContentRequestSchema,
  SubmitBatchResponseSchema,
  type IngestionBatch,
  type IngestionEntry,
  type GetDataContractResponse,
  type PlatformContentErrorCode,
  type PlatformContentIssue,
  type SearchContentItem,
  type SearchContentRequest,
  type SearchContentResponse,
  type PublishBatchRequest,
  type PublishBatchResponse,
  type SubmitBatchResponse,
} from "@surreal-ck/shared/platform-content";
import { PLATFORM_CONTENT_LIMITS, sha256Hex, validatePlatformContentBatch } from "@surreal-ck/shared/platform-content";
import { SOURCE_LICENSE_ACTIONS } from "@surreal-ck/shared/product-entitlement";
import { z } from "zod";

export type ContentOperator = Readonly<{
  subject: string;
  capabilities: readonly string[];
}>;

const ContentSourceActionSchema = z.enum(SOURCE_LICENSE_ACTIONS);
export type ContentSourceAction = z.infer<typeof ContentSourceActionSchema>;

export type ContentSourceLicenseRevision = Readonly<{
  revision: number;
  licenseKind: string;
  allowedActions: readonly ContentSourceAction[];
  effectiveFrom: string;
  effectiveUntil: string | null;
  evidenceUrl: string | null;
  evidenceText: string | null;
  createdBySubject?: string;
  createdAt?: string;
}>;

export type ContentSourceRegistration = Readonly<{
  sourceKey: string;
  label: string;
  status: "active" | "inactive";
  allowedActions: readonly ContentSourceAction[];
  jurisdiction?: string | null;
  baseUrl?: string;
  license?: ContentSourceLicenseRevision | null;
}>;

const HttpUrlSchema = z.string().trim().min(1).max(4096).refine((value) => {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}, "必须是带主机名的 http / https URL");

const TimestampSchema = z.string().trim().refine((value) => Number.isFinite(Date.parse(value)), "必须是有效时间戳");

export const ContentSourceRegistrationInputSchema = z.strictObject({
  sourceKey: z.string().trim().min(1).max(256).refine((value) => !/\s|:/u.test(value), "sourceKey 不能包含空白或 RecordId 分隔符"),
  label: z.string().trim().min(1).max(512),
  jurisdiction: z.string().trim().min(1).max(128).nullable().optional(),
  baseUrl: HttpUrlSchema,
  status: z.enum(["active", "inactive"]),
  allowedActions: z.array(ContentSourceActionSchema).min(1).max(SOURCE_LICENSE_ACTIONS.length),
  license: z.strictObject({
    licenseKind: z.string().trim().min(1).max(128),
    allowedActions: z.array(ContentSourceActionSchema).min(1).max(SOURCE_LICENSE_ACTIONS.length),
    effectiveFrom: TimestampSchema,
    effectiveUntil: TimestampSchema.nullable().optional(),
    evidenceUrl: HttpUrlSchema.nullable().optional(),
    evidenceText: z.string().trim().min(1).max(4096).nullable().optional(),
  }).superRefine((value, context) => {
    if (value.effectiveUntil && Date.parse(value.effectiveUntil) < Date.parse(value.effectiveFrom)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["effectiveUntil"], message: "许可结束时间不能早于生效时间" });
    }
  }),
  expectedLicenseRevision: z.number().int().min(1).nullable().optional(),
});
export type ContentSourceRegistrationInput = z.infer<typeof ContentSourceRegistrationInputSchema>;

export type ContentBatchSummary = Readonly<{
  batchId: string;
  actorSubject: string;
  idempotencyKey: string;
  requestDigest: string;
  receivedAt: string;
  status: StoredContentBatch["status"];
  validationRevision: number;
  entryCount: number;
  acceptedCount: number;
  duplicateCount: number;
  rejectedCount: number;
  publishedCount: number;
  sourceKeys: readonly string[];
}>;

export type ContentBatchSummaryPage = Readonly<{
  items: readonly ContentBatchSummary[];
  nextCursor: string | null;
}>;

export type ContentAuditEvent = Readonly<{
  eventId: string;
  kind: string;
  actorSubject: string;
  occurredAt: string;
  batchId: string | null;
  entryKey: string | null;
  details: Record<string, unknown>;
}>;

export type ContentAuditPage = Readonly<{
  items: readonly ContentAuditEvent[];
  nextCursor: string | null;
}>;

export type ContentSourceProvider = {
  list(): Promise<readonly ContentSourceRegistration[]>;
};

export type StoredContentBatch = {
  batchId: string;
  actorSubject: string;
  idempotencyKey: string;
  requestDigest: string;
  request: IngestionBatch;
  receivedAt: string;
  status: SubmitBatchResponse["status"] | "published";
  validationRevision: number;
  sourceLicenseSnapshot?: Readonly<Record<string, ContentSourceLicenseRevision>>;
  entries: Array<{
    entryKey: string;
    operation: IngestionEntry["operation"];
    status: "accepted" | "duplicate" | "rejected";
    issues: PlatformContentIssue[];
    publicationStatus?: "published" | "withdrawn" | null;
  }>;
};

export type StoredPublishedContent = SearchContentItem & {
  sourceRecordKey: string | null;
  bodySha256: string;
  publicationRevision: number;
};

export type PublicationApplyResult = Readonly<{
  status: "published" | "unchanged" | "blocked" | "failed";
  versionId: string | null;
  issues: PlatformContentIssue[];
}>;

export type PublicationReservation = Readonly<{
  publicationId: string;
  batchId: string;
  actorSubject: string;
  idempotencyKey: string;
  validationRevision: number;
  entryKeys: readonly string[];
}>;

export type PublicationReservationResult =
  | Readonly<{ kind: "created" | "resume"; reservation: PublicationReservation }>
  | Readonly<{ kind: "replay"; response: PublishBatchResponse }>
  | Readonly<{ kind: "conflict" }>;

// 请求语噪声（动词/客套/来源提示），语言层级而非领域词表——不含任何法律词。
const REQUEST_QUERY_NOISE = /请|帮我|麻烦|想要|查找|查询|检索|搜索|寻找|查一下|查下|看看|有关|关于|相关|一下/gu;
// 编号条目引用（第X条/款/项/号/章/节）是通用编号文档语法：剥离后留下主体名称，
// 例如"合同法第四百条"→"合同法"，能命中写成《合同法》第四百条的语料。
const ORDINAL_ITEM_SPAN = /第[\p{N}\p{Script=Han}]{1,8}[条款项号章节]/gu;

function stripRequestQueryNoise(query: string): string {
  return query
    .replace(REQUEST_QUERY_NOISE, " ")
    .replace(/(?:并)?给出官方来源链接/gu, " ")
    .replace(/[，。？?、,.!！；;：:\s]+/g, " ")
    .trim();
}

/** 自然语言问句拆成可做 CONTAINS 的短语，避免整句检索零命中后误进人工检索。 */
export function searchQueryCandidates(query: string): string[] {
  const seen = new Set<string>();
  const add = (value: string | null | undefined) => {
    const next = value?.trim();
    if (!next || next.length < 2 || seen.has(next)) return;
    seen.add(next);
  };

  add(query);
  const stripped = stripRequestQueryNoise(query);
  add(stripped);

  for (const part of stripped.split(/的|和|与|及|或|\s+/u)) {
    const trimmed = part.trim();
    add(trimmed);
    add(trimmed.replace(ORDINAL_ITEM_SPAN, " "));
    // 中文复合名词末位多为类别词（案例/记录/办法……），渐进截尾提供召回兜底；
    // 纯结构规则且只对纯汉字片段生效——含数字/括号的编号串截短只是噪声。
    if (/^[\p{Script=Han}]+$/u.test(trimmed)) {
      if (trimmed.length > 4) add(trimmed.slice(0, -1));
      if (trimmed.length > 5) add(trimmed.slice(0, -2));
    }
  }
  return [...seen];
}

export interface PlatformContentStore {
  findBatchByIdempotency(input: Readonly<{ actorSubject: string; idempotencyKey: string }>): Promise<StoredContentBatch | null>;
  saveBatch(batch: StoredContentBatch): Promise<void>;
  getBatch(batchId: string): Promise<StoredContentBatch | null>;
  findBySourceRecord(input: Readonly<{ sourceKey: string; recordKey: string }>): Promise<StoredPublishedContent | null>;
  searchPublished(input: SearchContentRequest): Promise<StoredPublishedContent[]>;
  reconcileCitationResolutions?(input: Readonly<{ actorSubject: string }>): Promise<Readonly<{
    scanned: number;
    verified: number;
    proposed: number;
    ambiguous: number;
    unchanged: number;
  }>>;
  applyPublication(input: Readonly<{
    batch: StoredContentBatch;
    entryKey: string;
    actorSubject: string;
    publicationId: string;
  }>): Promise<PublicationApplyResult>;
  /** 已提交条目的稳定收据（包括明确阻断/失败）；恢复不重新执行已提交条目。 */
  findPublicationEntryResult(input: Readonly<{ publicationId: string; entryKey: string }>): Promise<PublicationApplyResult | null>;
  savePublicationEntryResult(input: Readonly<{ publicationId: string; entryKey: string; result: PublicationApplyResult }>): Promise<PublicationApplyResult>;
  findPublicationByIdempotency(input: Readonly<{ actorSubject: string; idempotencyKey: string }>): Promise<PublishBatchResponse | null>;
  /**
   * 预留发布请求的幂等键。持久化实现应借助唯一索引原子地创建 pending 行，
   * 这样进程中断后可以从同一 reservation 恢复，而不会重复生成版本/事件。
   */
  reservePublication(input: Readonly<{
    reservation: PublicationReservation;
  }>): Promise<PublicationReservationResult>;
  /** 将逐项结果与批次状态一次性落盘，完成 pending reservation。 */
  completePublication(input: Readonly<{
    reservation: PublicationReservation;
    response: PublishBatchResponse;
  }>): Promise<PublishBatchResponse>;
  listSources?(): Promise<readonly ContentSourceRegistration[]>;
  registerSource?(input: Readonly<{
    source: ContentSourceRegistrationInput;
    actorSubject: string;
  }>): Promise<ContentSourceRegistration>;
  listBatchSummaries?(input: Readonly<{
    cursor: string | null;
    limit: number;
    status?: StoredContentBatch["status"];
  }>): Promise<ContentBatchSummaryPage>;
  listAuditEvents?(input: Readonly<{
    cursor: string | null;
    limit: number;
    kind?: string;
    batchId?: string;
  }>): Promise<ContentAuditPage>;
}

export class ContentServiceError extends Error {
  constructor(
    readonly code: PlatformContentErrorCode,
    message: string,
    readonly details: Readonly<{ entryKey?: string; fieldPath?: string; retryable?: boolean }> = {},
  ) {
    super(message);
    this.name = "ContentServiceError";
  }
}

function issue(
  code: PlatformContentErrorCode,
  message: string,
  details: Readonly<{ entryKey?: string; fieldPath?: string; retryable?: boolean }> = {},
): PlatformContentIssue {
  return {
    code,
    ...details,
    message,
    retryable: details.retryable ?? false,
  };
}

function unknownCollectionKeys(
  collections: readonly string[] | undefined,
  catalog: ReadonlySet<string> | null,
): string[] {
  if (!collections || collections.length === 0) return [];
  const active = catalog ?? new Set<string>();
  return collections.filter((key) => !active.has(key));
}

function requireCapability(actor: ContentOperator, capability: string): void {
  if (!actor.subject.trim()) throw new ContentServiceError("forged_actor", "运营 actor subject 不能为空");
  if (!actor.capabilities.includes(capability)) {
    throw new ContentServiceError("source_not_authorized", `缺少 ${capability} 能力`, { retryable: false });
  }
}

function requestJson(request: IngestionBatch): string {
  return JSON.stringify(request);
}

function batchStatus(entries: StoredContentBatch["entries"]): StoredContentBatch["status"] {
  if (entries.every((entry) => entry.status === "rejected")) return "rejected";
  if (entries.some((entry) => entry.status === "rejected")) return "partially_validated";
  return "ready";
}

function encodeCursor(offset: number): string {
  return `o${offset.toString(36)}`;
}

function decodeCursor(cursor: string | null | undefined): number {
  if (!cursor) return 0;
  if (!/^o[0-9a-z]+$/u.test(cursor)) throw new ContentServiceError("invalid_request", "分页游标无效");
  const offset = Number.parseInt(cursor.slice(1), 36);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new ContentServiceError("invalid_request", "分页游标无效");
  return offset;
}

function batchSummary(batch: StoredContentBatch): ContentBatchSummary {
  const sourceKeys = new Set<string>();
  for (const item of batch.request.items) {
    if (item.operation === "upsert") sourceKeys.add(item.payload.source.sourceKey);
  }
  return {
    batchId: batch.batchId,
    actorSubject: batch.actorSubject,
    idempotencyKey: batch.idempotencyKey,
    requestDigest: batch.requestDigest,
    receivedAt: batch.receivedAt,
    status: batch.status,
    validationRevision: batch.validationRevision,
    entryCount: batch.entries.length,
    acceptedCount: batch.entries.filter((entry) => entry.status === "accepted").length,
    duplicateCount: batch.entries.filter((entry) => entry.status === "duplicate").length,
    rejectedCount: batch.entries.filter((entry) => entry.status === "rejected").length,
    publishedCount: batch.entries.filter((entry) => entry.publicationStatus === "published").length,
    sourceKeys: [...sourceKeys].sort(),
  };
}

function responseFromBatch(batch: StoredContentBatch): SubmitBatchResponse {
  return SubmitBatchResponseSchema.parse({
    batchId: batch.batchId,
    receivedAt: batch.receivedAt,
    status: batch.status,
    entries: batch.entries.map((entry) => ({
      entryKey: entry.entryKey,
      status: entry.status,
      issues: entry.issues,
    })),
  });
}

export type PlatformContentServiceOptions = Readonly<{
  store: PlatformContentStore;
  sources?: readonly ContentSourceRegistration[];
  sourceProvider?: ContentSourceProvider;
  /** 活跃集合键。载荷带 collections 时必填；缺省载荷不查目录。 */
  activeCollectionKeys?: () => Promise<readonly string[]>;
  now?: () => Date;
  limits?: Partial<Parameters<typeof validatePlatformContentBatch>[1]>;
  idFactory?: (prefix: string) => string;
}>;

export class PlatformContentService {
  private readonly sourceMap: Map<string, ContentSourceRegistration>;
  private readonly now: () => Date;
  private readonly idFactory: (prefix: string) => string;

  constructor(private readonly options: PlatformContentServiceOptions) {
    this.sourceMap = new Map((options.sources ?? []).map((source) => [source.sourceKey, source]));
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? ((prefix) => `${prefix}_${crypto.randomUUID()}`);
  }

  private async collectionCatalog(items: readonly IngestionEntry[]): Promise<ReadonlySet<string> | null> {
    const needed = items.some((item) => item.operation === "upsert" && (item.payload.collections?.length ?? 0) > 0);
    if (!needed) return null;
    const load = this.options.activeCollectionKeys;
    if (!load) throw new ContentServiceError("invalid_request", "内容集合目录未配置，不能接受 collections");
    return new Set(await load());
  }

  private async currentSourceMap(): Promise<ReadonlyMap<string, ContentSourceRegistration>> {
    if (this.options.sourceProvider) {
      return new Map((await this.options.sourceProvider.list()).map((source) => [source.sourceKey, source]));
    }
    return this.sourceMap;
  }

  async getDataContract(actor: ContentOperator, requestInput: unknown = {}): Promise<GetDataContractResponse> {
    requireCapability(actor, "content.read");
    const request = GetDataContractRequestSchema.parse(requestInput);
    if (request.contractVersion !== null && request.contractVersion !== undefined && request.contractVersion !== "1") {
      throw new ContentServiceError("unsupported_contract", `不支持的数据契约版本 ${request.contractVersion}`);
    }
    const sources = await this.currentSourceMap();
    const sourceList = [...sources.values()].sort((left, right) => left.sourceKey.localeCompare(right.sourceKey));
    const sourceOffset = decodeCursor(request.sourceCursor);
    const sourcePage = sourceList.slice(sourceOffset, sourceOffset + 100);
    return GetDataContractResponseSchema.parse({
      contractVersion: "1",
      operations: ["get_data_contract", "search_content", "submit_batch", "inspect_batch", "publish_batch"],
      limits: { ...PLATFORM_CONTENT_LIMITS, ...this.options.limits },
      errorCodes: [
        "unsupported_contract", "invalid_request", "forged_actor", "payload_too_large",
        "source_not_registered", "source_not_authorized", "required_field_missing", "locator_mismatch",
        "identity_ambiguous", "stale_version", "validation_stale", "idempotency_conflict", "publish_failed",
        "duplicate_entry_key", "duplicate_target",
      ],
      // 契约保持稳定；许可修订等运营字段通过来源管理接口返回，不混入 MCP v1 schema。
      sources: sourcePage.map((source) => ({
        sourceKey: source.sourceKey,
        label: source.label,
        status: source.status,
        allowedActions: [...source.allowedActions],
      })),
      sourceNextCursor: sourceOffset + sourcePage.length < sourceList.length ? encodeCursor(sourceOffset + sourcePage.length) : null,
      examples: ["submit_batch: 合法的 IngestionBatch JSON", "inspect_batch: 使用返回的 batchId 与 validationRevision", "publish_batch: 先审阅条目后提交 entryKeys"],
    });
  }

  async submitBatch(actor: ContentOperator, requestInput: unknown): Promise<SubmitBatchResponse> {
    requireCapability(actor, "content.submit");
    const parsed = IngestionBatchSchema.safeParse(requestInput);
    if (!parsed.success) {
      const actorAttempt = parsed.error.issues.some((entry) => entry.path.includes("actor") || entry.path.includes("subject"));
      throw new ContentServiceError(actorAttempt ? "forged_actor" : "invalid_request", "成品批次不符合契约结构");
    }
    const request = parsed.data;
    const sourceMap = await this.currentSourceMap();
    const requestDigest = await sha256Hex(requestJson(request));
    const existing = await this.options.store.findBatchByIdempotency({
      actorSubject: actor.subject,
      idempotencyKey: request.idempotencyKey,
    });
    if (existing) {
      if (existing.requestDigest !== requestDigest) {
        throw new ContentServiceError("idempotency_conflict", "同一 actor 与幂等键对应了不同请求");
      }
      return responseFromBatch(existing);
    }

    const validation = await validatePlatformContentBatch(request, this.options.limits);
    if (!validation.ok && !validation.issues.some((entry) => entry.entryKey)) {
      throw new ContentServiceError(validation.code, validation.issues[0]?.message ?? "成品批次校验失败");
    }
    const issuesByEntry = new Map<string, PlatformContentIssue[]>();
    for (const validationIssue of validation.ok ? [] : validation.issues) {
      if (!validationIssue.entryKey) continue;
      const current = issuesByEntry.get(validationIssue.entryKey) ?? [];
      current.push({
        code: validationIssue.code,
        entryKey: validationIssue.entryKey,
        fieldPath: validationIssue.fieldPath,
        message: validationIssue.message,
        retryable: validationIssue.retryable,
      });
      issuesByEntry.set(validationIssue.entryKey, current);
    }

    const entries: StoredContentBatch["entries"] = [];
    const sourceLicenseSnapshot: Record<string, ContentSourceLicenseRevision> = {};
    const catalog = await this.collectionCatalog(request.items);
    for (const entry of request.items) {
      if (entry.operation === "withdraw") requireCapability(actor, "content.withdraw");
      if (entry.operation === "restore") requireCapability(actor, "content.restore");
      const entryIssues = [...(issuesByEntry.get(entry.entryKey) ?? [])];
      if (entry.operation === "upsert") {
        const source = sourceMap.get(entry.payload.source.sourceKey);
        if (source?.license) sourceLicenseSnapshot[source.sourceKey] = source.license;
        if (!source) {
          entryIssues.push(issue("source_not_registered", `来源 ${entry.payload.source.sourceKey} 未登记`, { entryKey: entry.entryKey }));
        } else if (source.status !== "active" || !source.allowedActions.includes("submit")) {
          entryIssues.push(issue("source_not_authorized", `来源 ${entry.payload.source.sourceKey} 当前不允许提交`, { entryKey: entry.entryKey }));
        }
        const unknown = unknownCollectionKeys(entry.payload.collections, catalog);
        if (unknown.length > 0) {
          entryIssues.push(issue("invalid_request", `未知内容集合：${unknown.join("、")}`, {
            entryKey: entry.entryKey,
            fieldPath: "payload.collections",
          }));
        }
        if (entryIssues.length === 0 && entry.payload.source.recordKey) {
          const duplicate = await this.options.store.findBySourceRecord({
            sourceKey: entry.payload.source.sourceKey,
            recordKey: entry.payload.source.recordKey,
          });
          const submittedDigest = validation.ok ? validation.bodyDigests[entry.entryKey] : null;
          if (duplicate && submittedDigest && duplicate.bodySha256 === submittedDigest) {
            entries.push({ entryKey: entry.entryKey, operation: entry.operation, status: "duplicate", issues: [] });
            continue;
          }
        }
      }
      entries.push({
        entryKey: entry.entryKey,
        operation: entry.operation,
        status: entryIssues.some((entryIssue) => entryIssue.code !== "identity_ambiguous") ? "rejected" : "accepted",
        issues: entryIssues,
      });
    }

    const batch: StoredContentBatch = {
      batchId: this.idFactory("batch"),
      actorSubject: actor.subject,
      idempotencyKey: request.idempotencyKey,
      requestDigest,
      request,
      receivedAt: this.now().toISOString(),
      status: batchStatus(entries),
      validationRevision: 1,
      sourceLicenseSnapshot,
      entries,
    };
    await this.options.store.saveBatch(batch);
    return responseFromBatch(batch);
  }

  async inspectBatch(actor: ContentOperator, batchId: string): Promise<StoredContentBatch> {
    requireCapability(actor, "content.read");
    const batch = await this.options.store.getBatch(batchId);
    if (!batch) throw new ContentServiceError("identity_ambiguous", "批次不存在或不可访问");
    return batch;
  }

  async inspectBatchResponse(actor: ContentOperator, requestInput: unknown): Promise<import("@surreal-ck/shared/platform-content").InspectBatchResponse> {
    const request = InspectBatchRequestSchema.parse(requestInput);
    const batch = await this.inspectBatch(actor, request.batchId);
    const offset = decodeCursor(request.cursor);
    const limit = request.limit ?? 20;
    const page = batch.entries.slice(offset, offset + limit);
    return InspectBatchResponseSchema.parse({
      batchId: batch.batchId,
      validationRevision: batch.validationRevision,
      status: batch.status,
      entries: page.map((entry) => ({
        entryKey: entry.entryKey,
        operation: entry.operation,
        status: entry.status === "rejected" ? "blocked" : entry.status === "duplicate" ? "unchanged" : entry.publicationStatus ? "published" : "ready",
        issues: entry.issues,
        diff: null,
        publicationStatus: entry.publicationStatus ?? null,
      })),
      nextCursor: offset + page.length < batch.entries.length ? encodeCursor(offset + page.length) : null,
    });
  }

  async inspectBatchDetail(actor: ContentOperator, batchId: string): Promise<Readonly<{
    batch: StoredContentBatch;
    summary: ContentBatchSummary;
  }>> {
    const batch = await this.inspectBatch(actor, batchId);
    return { batch, summary: batchSummary(batch) };
  }

  async listSources(actor: ContentOperator): Promise<readonly ContentSourceRegistration[]> {
    requireCapability(actor, "content.read");
    return [...(await this.currentSourceMap()).values()].sort((left, right) => left.sourceKey.localeCompare(right.sourceKey));
  }

  async registerSource(actor: ContentOperator, requestInput: unknown): Promise<ContentSourceRegistration> {
    requireCapability(actor, "content.source.manage");
    const parsed = ContentSourceRegistrationInputSchema.safeParse(requestInput);
    if (!parsed.success) throw new ContentServiceError("invalid_request", "来源登记内容不符合契约结构");
    let source: ContentSourceRegistration;
    try {
      source = this.options.store.registerSource
        ? await this.options.store.registerSource({ source: parsed.data, actorSubject: actor.subject })
        : {
          sourceKey: parsed.data.sourceKey,
          label: parsed.data.label,
          status: parsed.data.status,
          allowedActions: [...parsed.data.allowedActions],
          jurisdiction: parsed.data.jurisdiction ?? null,
          baseUrl: parsed.data.baseUrl,
          license: {
            revision: (this.sourceMap.get(parsed.data.sourceKey)?.license?.revision ?? 0) + 1,
            licenseKind: parsed.data.license.licenseKind,
            allowedActions: [...parsed.data.license.allowedActions],
            effectiveFrom: parsed.data.license.effectiveFrom,
            effectiveUntil: parsed.data.license.effectiveUntil ?? null,
            evidenceUrl: parsed.data.license.evidenceUrl ?? null,
            evidenceText: parsed.data.license.evidenceText ?? null,
            createdBySubject: actor.subject,
          },
          } satisfies ContentSourceRegistration;
    } catch (error) {
      if (String(error).includes("platform-content-stale-source")) {
        throw new ContentServiceError("stale_version", "来源许可修订已变化，请重新加载后再保存");
      }
      throw error;
    }
    this.sourceMap.set(source.sourceKey, source);
    return source;
  }

  async listBatchSummaries(actor: ContentOperator, input: Readonly<{
    cursor?: string | null;
    limit?: number;
    status?: StoredContentBatch["status"];
  }> = {}): Promise<ContentBatchSummaryPage> {
    requireCapability(actor, "content.read");
    const limit = input.limit ?? 25;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new ContentServiceError("invalid_request", "limit 必须是 1 到 100 的整数");
    const cursor = input.cursor ?? null;
    decodeCursor(cursor);
    if (this.options.store.listBatchSummaries) return this.options.store.listBatchSummaries({ cursor, limit, ...(input.status ? { status: input.status } : {}) });
    const all = [...(this.options.store instanceof InMemoryPlatformContentStore ? this.options.store.listBatches() : [])]
      .filter((batch) => !input.status || batch.status === input.status)
      .sort((left, right) => right.receivedAt.localeCompare(left.receivedAt));
    const offset = decodeCursor(cursor);
    const page = all.slice(offset, offset + limit).map(batchSummary);
    return { items: page, nextCursor: offset + page.length < all.length ? encodeCursor(offset + page.length) : null };
  }

  async listAuditEvents(actor: ContentOperator, input: Readonly<{
    cursor?: string | null;
    limit?: number;
    kind?: string;
    batchId?: string;
  }> = {}): Promise<ContentAuditPage> {
    requireCapability(actor, "content.read");
    const limit = input.limit ?? 25;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new ContentServiceError("invalid_request", "limit 必须是 1 到 100 的整数");
    const cursor = input.cursor ?? null;
    decodeCursor(cursor);
    if (this.options.store.listAuditEvents) return this.options.store.listAuditEvents({ cursor, limit, ...(input.kind ? { kind: input.kind } : {}), ...(input.batchId ? { batchId: input.batchId } : {}) });
    if (this.options.store instanceof InMemoryPlatformContentStore) {
      return this.options.store.listAuditEvents({ cursor, limit, ...(input.kind ? { kind: input.kind } : {}), ...(input.batchId ? { batchId: input.batchId } : {}) });
    }
    return { items: [], nextCursor: null };
  }

  async publishBatch(actor: ContentOperator, requestInput: unknown): Promise<PublishBatchResponse> {
    requireCapability(actor, "content.publish");
    const parsed = PublishBatchRequestSchema.safeParse(requestInput);
    if (!parsed.success) throw new ContentServiceError("invalid_request", "发布请求不符合契约结构");
    const request: PublishBatchRequest = parsed.data;
    const batch = await this.options.store.getBatch(request.batchId);
    if (!batch) throw new ContentServiceError("identity_ambiguous", "批次不存在或不可访问");
    if (batch.validationRevision !== request.validationRevision) {
      throw new ContentServiceError("validation_stale", "批次校验修订已变化，请重新 inspect_batch");
    }

    let reservation = {
      publicationId: this.idFactory("publication"),
      batchId: request.batchId,
      actorSubject: actor.subject,
      idempotencyKey: request.idempotencyKey,
      validationRevision: request.validationRevision,
      entryKeys: request.entryKeys,
    };
    const reserved = await this.options.store.reservePublication({ reservation });
    if (reserved.kind === "replay") return reserved.response;
    if (reserved.kind === "conflict") {
      throw new ContentServiceError("idempotency_conflict", "同一 actor 与幂等键对应了不同发布请求");
    }
    // 跨进程恢复使用既有 reservation，已提交条目从收据恢复，不重新校验旧修订。
    reservation.publicationId = reserved.reservation.publicationId;
    const entriesByKey = new Map(batch.entries.map((entry) => [entry.entryKey, entry]));
    let sourceMap: ReturnType<PlatformContentService["currentSourceMap"]> | undefined;
    let catalog: ReturnType<PlatformContentService["collectionCatalog"]> | undefined;
    const resultEntries: PublishBatchResponse["entries"] = [];
    for (const entryKey of request.entryKeys) {
      const receipt = { publicationId: reservation.publicationId, entryKey };
      const saved = await this.options.store.findPublicationEntryResult(receipt);
      if (saved) {
        resultEntries.push({ entryKey, ...saved });
        continue;
      }
      const entry = entriesByKey.get(entryKey);
      const requestEntry = batch.request.items.find((candidate) => candidate.entryKey === entryKey);
      let result: PublicationApplyResult | undefined;
      if (!entry) {
        result = { status: "blocked", versionId: null, issues: [issue("identity_ambiguous", "entryKey 不属于该批次", { entryKey })] };
      } else if (entry.status === "rejected") {
        result = { status: "blocked", versionId: null, issues: entry.issues };
      } else {
        if (requestEntry?.operation === "withdraw") requireCapability(actor, "content.withdraw");
        if (requestEntry?.operation === "restore") requireCapability(actor, "content.restore");
        if (requestEntry?.operation === "upsert") {
          const source = (await (sourceMap ??= this.currentSourceMap())).get(requestEntry.payload.source.sourceKey);
          if (source && !source.allowedActions.includes("publish")) {
            result = { status: "blocked", versionId: null, issues: [issue("source_not_authorized", `来源 ${requestEntry.payload.source.sourceKey} 当前不允许发布`, { entryKey })] };
          } else {
            const unknown = unknownCollectionKeys(requestEntry.payload.collections, await (catalog ??= this.collectionCatalog(batch.request.items)));
            if (unknown.length > 0) {
              result = { status: "blocked", versionId: null, issues: [issue("invalid_request", `未知内容集合：${unknown.join("、")}`, { entryKey, fieldPath: "payload.collections" })] };
            }
          }
        }
      }
      // 明确业务阻断也保存收据；如果同请求的另一执行者已经提交，以其真实收据为准。
      // applyPublication 自己保证内容写入与成功收据同事务，不存在先写内容再补成功收据的窗口。
      const applied = result
        ? await this.options.store.savePublicationEntryResult({ ...receipt, result })
        : await this.options.store.applyPublication({ batch, entryKey, actorSubject: actor.subject, publicationId: reservation.publicationId });
      resultEntries.push({ entryKey, ...applied });
    }
    const publishedCount = resultEntries.filter((entry) => entry.status === "published" || entry.status === "unchanged").length;
    const blockedCount = resultEntries.filter((entry) => entry.status === "blocked" || entry.status === "failed").length;
    const response = PublishBatchResponseSchema.parse({
      publicationId: reservation.publicationId,
      batchId: request.batchId,
      status: blockedCount === 0 ? "completed" : publishedCount === 0 ? "failed" : "partial",
      entries: resultEntries,
    });
    const completed = await this.options.store.completePublication({ reservation, response });
    if (publishedCount > 0 && this.options.store.reconcileCitationResolutions) {
      try {
        await this.options.store.reconcileCitationResolutions({ actorSubject: "system:citation-resolver" });
      } catch (cause) {
        console.error("[platform-content] citation resolution reconciliation failed", {
          batchId: request.batchId,
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
    }
    return completed;
  }

  async searchContent(actor: ContentOperator, requestInput: unknown): Promise<SearchContentResponse> {
    requireCapability(actor, "content.read");
    const request = SearchContentRequestSchema.parse(requestInput);
    return this.search(request);
  }

  /** 运营端便捷检索。产品用户须走调用者绑定的内容授权会话。 */
  async searchPublishedForOperator(actor: ContentOperator, requestInput: unknown): Promise<SearchContentResponse> {
    requireCapability(actor, "content.read");
    const parsed = PublicLegalSearchRequestSchema.safeParse(requestInput);
    if (!parsed.success) throw new ContentServiceError("invalid_request", "内容库检索参数不符合契约结构");
    const request: SearchContentRequest = {
      filters: {
        query: parsed.data.query,
        kind: parsed.data.kind ?? null,
        sourceKey: parsed.data.sourceKey ?? null,
        caseNumber: parsed.data.caseNumber ?? null,
        publicationStatus: "published",
      },
      limit: parsed.data.limit,
    };
    const exact = await this.search(request);
    if (exact.items.length > 0 || !parsed.data.query) return exact;

    for (const fallbackQuery of searchQueryCandidates(parsed.data.query).slice(1)) {
      const fallback = await this.search({
        ...request,
        filters: { ...request.filters, query: fallbackQuery },
      });
      if (fallback.items.length > 0) return fallback;
    }
    return exact;
  }

  private async search(request: SearchContentRequest): Promise<SearchContentResponse> {
    const items = await this.options.store.searchPublished(request);
    return SearchContentResponseSchema.parse({
      items: items.slice(0, request.limit ?? 20).map(({ sourceRecordKey: _sourceRecordKey, bodySha256: _bodySha256, publicationRevision: _publicationRevision, ...item }) => item),
      nextCursor: null,
    });
  }
}

/**
 * 单进程测试/本地 runner 使用的实现；生产可替换为同一接口的 Surreal adapter，
 * 因而 HTTP 与 MCP 不需要复制校验和幂等逻辑。
 */
export class InMemoryPlatformContentStore implements PlatformContentStore {
  private readonly batches = new Map<string, StoredContentBatch>();
  private readonly idempotency = new Map<string, string>();
  private readonly published: StoredPublishedContent[] = [];
  private readonly sources = new Map<string, ContentSourceRegistration>();
  private readonly audits: ContentAuditEvent[] = [];
  private readonly publications = new Map<string, {
    reservation: PublicationReservation;
    response: PublishBatchResponse | null;
  }>();
  private readonly publicationRevisions = new Map<string, number>();
  private readonly publicationEntryResults = new Map<string, PublicationApplyResult>();
  private readonly publicationEntryInFlight = new Map<string, Promise<PublicationApplyResult>>();
  private readonly collectionBindings = new Map<string, readonly string[]>();

  collectionBinding(itemId: string): readonly string[] | null {
    return this.collectionBindings.get(itemId) ?? null;
  }

  async findBatchByIdempotency(input: { actorSubject: string; idempotencyKey: string }): Promise<StoredContentBatch | null> {
    const batchId = this.idempotency.get(`${input.actorSubject}\u0000${input.idempotencyKey}`);
    return batchId ? this.batches.get(batchId) ?? null : null;
  }

  async saveBatch(batch: StoredContentBatch): Promise<void> {
    this.batches.set(batch.batchId, batch);
    this.idempotency.set(`${batch.actorSubject}\u0000${batch.idempotencyKey}`, batch.batchId);
    this.audits.unshift({
      eventId: `audit_${crypto.randomUUID()}`,
      kind: "batch_received",
      actorSubject: batch.actorSubject,
      occurredAt: batch.receivedAt,
      batchId: batch.batchId,
      entryKey: null,
      details: { entryCount: batch.entries.length },
    });
  }

  async getBatch(batchId: string): Promise<StoredContentBatch | null> {
    return this.batches.get(batchId) ?? null;
  }

  async findBySourceRecord(input: { sourceKey: string; recordKey: string }): Promise<StoredPublishedContent | null> {
    return this.published.find((item) => item.version.sourceKey === input.sourceKey && item.sourceRecordKey === input.recordKey) ?? null;
  }

  async searchPublished(input: SearchContentRequest): Promise<StoredPublishedContent[]> {
    const query = input.filters?.query?.toLocaleLowerCase();
    return this.published.filter((item) => {
      if (input.filters?.kind && item.kind !== input.filters.kind) return false;
      if (input.filters?.sourceKey && item.version.sourceKey !== input.filters.sourceKey) return false;
      const publicationStatus = input.filters?.publicationStatus ?? "published";
      if (item.version.publicationStatus !== publicationStatus) return false;
      if (input.filters?.caseNumber && item.judgment?.caseNumber !== input.filters.caseNumber) return false;
      if (query && !`${item.title}\n${item.bodyText}`.toLocaleLowerCase().includes(query)) return false;
      return true;
    });
  }

  seedPublished(item: StoredPublishedContent): void {
    this.published.push(item);
  }

  async findPublicationEntryResult(input: { publicationId: string; entryKey: string }): Promise<PublicationApplyResult | null> {
    return this.publicationEntryResults.get(JSON.stringify([input.publicationId, input.entryKey])) ?? null;
  }

  async savePublicationEntryResult(input: { publicationId: string; entryKey: string; result: PublicationApplyResult }): Promise<PublicationApplyResult> {
    const key = JSON.stringify([input.publicationId, input.entryKey]);
    const existing = this.publicationEntryResults.get(key);
    if (existing) return existing;
    this.publicationEntryResults.set(key, input.result);
    return input.result;
  }

  async applyPublication(input: { batch: StoredContentBatch; entryKey: string; actorSubject: string; publicationId: string }): Promise<PublicationApplyResult> {
    const key = JSON.stringify([input.publicationId, input.entryKey]);
    const saved = this.publicationEntryResults.get(key);
    if (saved) return saved;
    const running = this.publicationEntryInFlight.get(key);
    if (running) return running;
    const operation = this.applyPublicationOnce(input).then(result => this.savePublicationEntryResult({ ...input, result }));
    this.publicationEntryInFlight.set(key, operation);
    try { return await operation; }
    finally { this.publicationEntryInFlight.delete(key); }
  }

  private async applyPublicationOnce(input: { batch: StoredContentBatch; entryKey: string; actorSubject: string; publicationId: string }): Promise<PublicationApplyResult> {
    const entry = input.batch.entries.find((candidate) => candidate.entryKey === input.entryKey);
    const requestEntry = input.batch.request.items.find((candidate) => candidate.entryKey === input.entryKey);
    if (!entry || !requestEntry) {
      return { status: "blocked", versionId: null, issues: [issue("identity_ambiguous", "发布条目不存在")] };
    }
    if (entry.status === "rejected") return { status: "blocked", versionId: null, issues: entry.issues };
    if (requestEntry.operation === "upsert") {
      const bodySha256 = await sha256Hex(requestEntry.payload.document.bodyText);
      const existingReceipt = this.publicationEntryResults.get(JSON.stringify([input.publicationId, input.entryKey]));
      if (existingReceipt) return existingReceipt;
      const sourceRecordKey = requestEntry.payload.source.recordKey;
      const existing = sourceRecordKey
        ? this.published.find((item) => item.version.sourceKey === requestEntry.payload.source.sourceKey && item.sourceRecordKey === sourceRecordKey)
        : undefined;
      if (existing && existing.bodySha256 === bodySha256) {
        this.rememberCollections(existing.itemId, requestEntry.payload.collections);
        return { status: "unchanged", versionId: existing.version.versionId, issues: [] };
      }
      const targetId = requestEntry.payload.target?.itemId;
      const target = targetId ? this.published.find((item) => item.itemId === targetId) : existing;
      if (target) {
        if (requestEntry.payload.target?.expectedVersionId && requestEntry.payload.target.expectedVersionId !== target.version.versionId) {
          return {
            status: "blocked",
            versionId: target.version.versionId,
            issues: [issue("stale_version", "目标内容版本已变化，请重新 inspect_batch")],
          };
        }
        if (
          requestEntry.payload.target?.expectedPublicationRevision !== undefined
          && requestEntry.payload.target.expectedPublicationRevision !== null
          && requestEntry.payload.target.expectedPublicationRevision !== target.publicationRevision
        ) {
          return {
            status: "blocked",
            versionId: target.version.versionId,
            issues: [issue("stale_version", "目标发布修订已变化，请重新 inspect_batch")],
          };
        }
        const next = this.published.find((item) => item.itemId === target.itemId);
        if (next) {
          const nextRevision = (this.publicationRevisions.get(target.itemId) ?? target.publicationRevision) + 1;
          const versionId = `version_${crypto.randomUUID().replaceAll("-", "")}`;
          const updated = this.toPublished(requestEntry, target.itemId, versionId, nextRevision, bodySha256);
          const index = this.published.indexOf(next);
          this.published[index] = updated;
          this.publicationRevisions.set(target.itemId, nextRevision);
          this.rememberCollections(target.itemId, requestEntry.payload.collections);
          return { status: "published", versionId, issues: [] };
        }
      }
      const itemId = `item_${crypto.randomUUID().replaceAll("-", "")}`;
      const versionId = `version_${crypto.randomUUID().replaceAll("-", "")}`;
      const published = this.toPublished(requestEntry, itemId, versionId, 1, bodySha256);
      this.published.push(published);
      this.publicationRevisions.set(itemId, 1);
      this.rememberCollections(itemId, requestEntry.payload.collections);
      return { status: "published", versionId, issues: [] };
    }
    const target = this.published.find((item) => item.itemId === requestEntry.payload.target.itemId);
    if (!target) return { status: "blocked", versionId: null, issues: [issue("identity_ambiguous", "目标内容不存在")] };
    const expectedVersionId = requestEntry.payload.target.expectedVersionId;
    const expectedPublicationRevision = requestEntry.payload.target.expectedPublicationRevision;
    const currentRevision = this.publicationRevisions.get(target.itemId) ?? target.publicationRevision;
    if ((expectedVersionId && expectedVersionId !== target.version.versionId) || expectedPublicationRevision === undefined || expectedPublicationRevision === null || expectedPublicationRevision !== currentRevision) {
      return { status: "blocked", versionId: target.version.versionId, issues: [issue("stale_version", "发布状态前提已变化，请重新 inspect_batch")] };
    }
    const nextStatus = requestEntry.operation === "withdraw" ? "withdrawn" : "published";
    const nextRevision = currentRevision + 1;
    const index = this.published.indexOf(target);
    this.published[index] = {
      ...target,
      version: { ...target.version, publicationStatus: nextStatus },
      publicationRevision: nextRevision,
    };
    this.publicationRevisions.set(target.itemId, nextRevision);
    return { status: "published", versionId: target.version.versionId, issues: [] };
  }

  async findPublicationByIdempotency(input: { actorSubject: string; idempotencyKey: string }): Promise<PublishBatchResponse | null> {
    const value = this.publications.get(`${input.actorSubject}\u0000${input.idempotencyKey}`);
    return value?.response ?? null;
  }

  async reservePublication(input: { reservation: PublicationReservation }): Promise<PublicationReservationResult> {
    const { reservation } = input;
    const key = `${reservation.actorSubject}\u0000${reservation.idempotencyKey}`;
    const existing = this.publications.get(key);
    if (!existing) {
      this.publications.set(key, { reservation, response: null });
      return { kind: "created", reservation };
    }
    if (
      existing.reservation.batchId !== reservation.batchId
      || existing.reservation.validationRevision !== reservation.validationRevision
      || existing.reservation.entryKeys.join("\u0000") !== reservation.entryKeys.join("\u0000")
    ) return { kind: "conflict" };
    if (existing.response) return { kind: "replay", response: existing.response };
    return { kind: "resume", reservation: existing.reservation };
  }

  async completePublication(input: { reservation: PublicationReservation; response: PublishBatchResponse }): Promise<PublishBatchResponse> {
    const key = `${input.reservation.actorSubject}\u0000${input.reservation.idempotencyKey}`;
    const existing = this.publications.get(key);
    if (existing?.response) return existing.response;
    const batch = this.batches.get(input.reservation.batchId);
    if (!existing || !batch) throw new Error("publication reservation or batch missing");
    this.publications.set(key, { reservation: input.reservation, response: input.response });
    const resultByEntry = new Map(input.response.entries.map((entry) => [entry.entryKey, entry]));
    for (const entry of batch.entries) {
      const result = resultByEntry.get(entry.entryKey);
      if (!result) continue;
      entry.status = result.status === "blocked" || result.status === "failed" ? "rejected" : "accepted";
      if (result.status === "published" || result.status === "unchanged") entry.publicationStatus = "published";
    }
    if (input.response.status === "completed") batch.status = "published";
    this.audits.unshift({
      eventId: `audit_${crypto.randomUUID()}`,
      kind: "publication_completed",
      actorSubject: input.reservation.actorSubject,
      occurredAt: new Date().toISOString(),
      batchId: input.reservation.batchId,
      entryKey: null,
      details: { publicationId: input.reservation.publicationId, status: input.response.status },
    });
    return input.response;
  }

  listBatches(): StoredContentBatch[] {
    return [...this.batches.values()];
  }

  async listSources(): Promise<readonly ContentSourceRegistration[]> {
    return [...this.sources.values()];
  }

  async registerSource(input: { source: ContentSourceRegistrationInput; actorSubject: string }): Promise<ContentSourceRegistration> {
    const current = this.sources.get(input.source.sourceKey);
    const currentRevision = current?.license?.revision ?? 0;
    if (input.source.expectedLicenseRevision !== undefined && input.source.expectedLicenseRevision !== null && input.source.expectedLicenseRevision !== currentRevision) {
      throw new ContentServiceError("stale_version", "来源许可修订已变化，请重新加载后再保存");
    }
    const source: ContentSourceRegistration = {
      sourceKey: input.source.sourceKey,
      label: input.source.label,
      status: input.source.status,
      allowedActions: [...input.source.allowedActions],
      jurisdiction: input.source.jurisdiction ?? null,
      baseUrl: input.source.baseUrl,
      license: {
        revision: currentRevision + 1,
        licenseKind: input.source.license.licenseKind,
        allowedActions: [...input.source.license.allowedActions],
        effectiveFrom: input.source.license.effectiveFrom,
        effectiveUntil: input.source.license.effectiveUntil ?? null,
        evidenceUrl: input.source.license.evidenceUrl ?? null,
        evidenceText: input.source.license.evidenceText ?? null,
        createdBySubject: input.actorSubject,
        createdAt: new Date().toISOString(),
      },
    };
    this.sources.set(source.sourceKey, source);
    this.audits.unshift({
      eventId: `audit_${crypto.randomUUID()}`,
      kind: current ? "source_updated" : "source_registered",
      actorSubject: input.actorSubject,
      occurredAt: new Date().toISOString(),
      batchId: null,
      entryKey: null,
      details: { sourceKey: source.sourceKey, licenseRevision: source.license?.revision ?? null },
    });
    return source;
  }

  async listBatchSummaries(input: { cursor: string | null; limit: number; status?: StoredContentBatch["status"] }): Promise<ContentBatchSummaryPage> {
    const all = this.listBatches()
      .filter((batch) => !input.status || batch.status === input.status)
      .sort((left, right) => right.receivedAt.localeCompare(left.receivedAt));
    const offset = decodeCursor(input.cursor);
    const page = all.slice(offset, offset + input.limit).map(batchSummary);
    return { items: page, nextCursor: offset + page.length < all.length ? encodeCursor(offset + page.length) : null };
  }

  async listAuditEvents(input: { cursor: string | null; limit: number; kind?: string; batchId?: string }): Promise<ContentAuditPage> {
    const all = this.audits.filter((event) => (!input.kind || event.kind === input.kind) && (!input.batchId || event.batchId === input.batchId));
    const offset = decodeCursor(input.cursor);
    const page = all.slice(offset, offset + input.limit);
    return { items: page, nextCursor: offset + page.length < all.length ? encodeCursor(offset + page.length) : null };
  }

  private rememberCollections(itemId: string, collections: readonly string[] | undefined): void {
    if (!collections || collections.length === 0) return;
    this.collectionBindings.set(itemId, [...collections]);
  }

  private toPublished(
    entry: Extract<IngestionEntry, { operation: "upsert" }>,
    itemId: string,
    versionId: string,
    publicationRevision: number,
    bodySha256: string,
  ): StoredPublishedContent {
    const payload = entry.payload;
    return {
      itemId,
      kind: payload.kind,
      title: payload.document.title,
      version: {
        versionId,
        versionLabel: payload.kind === "legislation" ? payload.legislation.versionLabel : null,
        sourceKey: payload.source.sourceKey,
        sourceUrl: payload.source.url,
        publishedAt: payload.source.publishedAt,
        updatedAt: payload.source.updatedAt,
        bodyBytes: new TextEncoder().encode(payload.document.bodyText).byteLength,
        publicationStatus: "published",
      },
      bodyText: payload.document.bodyText,
      legislation: payload.kind === "legislation" ? payload.legislation : null,
      judgment: payload.kind === "judicial_document" ? payload.judgment : null,
      sourceRecordKey: payload.source.recordKey,
      bodySha256,
      publicationRevision,
    };
  }
}
