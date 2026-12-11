/**
 * RR-012 资源保存确认动作的核心服务：一次用户确认 = 一个事件流
 * validating → embedding（或 disabled）→ persisting → session-updated → done。
 *
 * 所有 SurrealDB 写入都走调用者 workspace session（资源归因 DEFAULT $auth），
 * 不使用 root / service / employee 身份。失败只产出 error 事件——V1 没有
 * embedding 重试队列 / enqueue endpoint，前端保留草稿让用户再次点击保存。
 */
import { randomUUID, createHash } from "node:crypto";
import { RecordId, StringRecordId } from "surrealdb";
import type { Surreal } from "surrealdb";
import {
  validateResearchSaveRequest,
  type ResearchResourceDraft,
  type ResearchSaveEvent,
} from "@surreal-ck/shared";

export type EmbeddingProfile = {
  provider: string;
  model: string;
  dimensions: number;
  version: string;
  base_url?: string;
  api_format?: string;
};

export type EmbeddingProvider = {
  embed(input: { text: string; profile: EmbeddingProfile }): Promise<number[]>;
};

export type ResearchSaveDeps = {
  /** 调用者 workspace session（OIDC token authenticate 出来的 admin / participant access）。 */
  session: Surreal;
  /** 调用者主体——saveId 幂等键绑主体+会话推导行 id，跨用户/跨会话同键不碰撞。 */
  callerSubject: string;
  /** 服务端持 key 的 embedding 生成器；未配置而 workspace 有 profile 时保存失败。 */
  embeddingProvider?: EmbeddingProvider;
  checkWritable?: () => Promise<void>;
};

const SESSION_NOT_OPEN = "research-session-not-open";
const SAVE_ID_CONFLICT = "save-id-content-conflict";

/**  canonical JSON：键排序序列化，请求摘要对字段顺序稳定。 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** 与 legacy 检索实现一致的 embedding 文本拼装：标题 / 摘要 / 来源标题 / tags / 证据全文。 */
export function buildResourceEmbeddingText(draft: ResearchResourceDraft): string {
  return [
    draft.title,
    draft.summary,
    draft.sourceTitle,
    draft.tags.join("\n"),
    ...draft.evidence.map((item) => item.text),
  ]
    .filter(Boolean)
    .join("\n");
}

/** profile 维度变化即 key 变化，保证不同 profile 的向量不会混入同一相似度检索。 */
export function createEmbeddingProfileKey(profile: EmbeddingProfile): string {
  const provider = encodeURIComponent(profile.provider.trim().toLowerCase());
  const model = encodeURIComponent(profile.model.trim());
  const version = encodeURIComponent(profile.version.trim());
  return `provider=${provider}|model=${model}|dimensions=${profile.dimensions}|version=${version}`;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function stableHash(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function duplicateHashes(draft: ResearchResourceDraft): {
  content_hash: string;
  evidence_hash: string;
  source_hash: string;
} {
  return {
    content_hash: stableHash({
      resourceType: draft.resourceType,
      title: draft.title,
      summary: draft.summary,
      tags: draft.tags,
      structuredPayload: draft.structuredPayload,
    }),
    evidence_hash: stableHash(
      draft.evidence.map((item) => ({
        text: item.text,
        sourceUrl: item.sourceUrl,
        sourceTitle: item.sourceTitle,
      })),
    ),
    source_hash: stableHash({ sourceUrl: draft.sourceUrl, sourceTitle: draft.sourceTitle }),
  };
}

async function readEmbeddingProfile(session: Surreal): Promise<EmbeddingProfile | null> {
  const results = await session.query<[EmbeddingProfile | null]>(
    "SELECT * FROM ONLY workspace_embedding_profile:default;",
  );
  const profile = results[0];
  return profile ?? null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 执行一次保存动作，把进度作为事件流吐出。原子边界：资源主数据、向量记录与
 * research_session 更新在同一数据库事务内提交——persisting 失败不会留下半个资源。
 */
export async function* runResearchSave(
  deps: ResearchSaveDeps,
  input: unknown,
): AsyncGenerator<ResearchSaveEvent> {
  yield { kind: "validating" };
  const validation = validateResearchSaveRequest(input);
  if (!validation.ok) {
    const detail = validation.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    yield { kind: "error", stage: "validating", message: detail || "资源草稿校验失败" };
    return;
  }
  const { sessionId, draft } = validation.request;
  const saveId = validation.request.saveId;

  // 幂等键材与请求摘要在 embedding 之前计算——已提交结果的判定必须先于一切外部依赖。
  const saveKeyMaterial = saveId ? `save:${deps.callerSubject}:${sessionId}:${saveId}` : null;
  const resourceId = saveKeyMaterial
    ? new RecordId("resource_item", `u_${createHash("sha256").update(saveKeyMaterial, "utf8").digest("hex")}`)
    : new RecordId("resource_item", randomUUID());
  const saveDigest = saveId
    ? createHash("sha256").update(canonicalJson({ sessionId, subject: deps.callerSubject, draft }), "utf8").digest("hex")
    : null;

  // 已提交结果优先（dot 复审 #797）：行在库且摘要相同即证明首轮事务已提交——
  // 直接回原资源，不调 embedding provider、不要求会话仍 open；
  // 摘要不符在调 provider 前拒绝（绝不静默覆盖、也不浪费一次计费生成）。
  if (saveId && saveDigest) {
    let existingRow: { save_digest?: string | null } | null = null;
    try {
      const rows = await deps.session.query<[{ save_digest?: string | null } | null]>(
        "SELECT save_digest FROM ONLY $resource_id;",
        { resource_id: resourceId },
      );
      existingRow = rows?.[0] ?? null;
    } catch {
      // 读不到按无已提交结果处理——正常路径的事务内判定仍是权威兜底。
    }
    if (existingRow) {
      if (existingRow.save_digest === saveDigest) {
        yield { kind: "embedding", status: "reused" };
        yield { kind: "done", resourceId: resourceId.toString(), embeddingStatus: "reused" };
        return;
      }
      yield { kind: "error", stage: "persisting", message: "同一保存键的内容已变化：请重新编辑后再保存（原内容不会被覆盖）" };
      return;
    }
  }

  // ── embedding 阶段：有 profile 才生成；没有 profile = 语义索引未配置，保存仍可继续 ──
  let profile: EmbeddingProfile | null;
  try {
    profile = await readEmbeddingProfile(deps.session);
  } catch (error) {
    yield { kind: "error", stage: "embedding", message: errorMessage(error) };
    return;
  }

  let vector: number[] | null = null;
  if (profile) {
    yield { kind: "embedding", status: "generating" };
    if (!deps.embeddingProvider) {
      yield { kind: "error", stage: "embedding", message: "embedding provider 未在服务端配置" };
      return;
    }
    try {
      vector = await deps.embeddingProvider.embed({ text: buildResourceEmbeddingText(draft), profile });
    } catch (error) {
      yield { kind: "error", stage: "embedding", message: errorMessage(error) };
      return;
    }
    if (vector.length !== profile.dimensions) {
      yield {
        kind: "error",
        stage: "embedding",
        message: `embedding 维度 ${vector.length} 与 profile 配置 ${profile.dimensions} 不一致`,
      };
      return;
    }
  } else {
    yield { kind: "embedding", status: "disabled" };
  }

  // ── persisting：单事务写 resource_item（+ resource_embedding）+ research_session ──
  yield { kind: "persisting" };
  // 幂等键→确定性行 id：重试/重放落到同一行（INSERT ON DUPLICATE 原地更新），
  // 绝不因「已落库但确认未送达」产生重复资源。无键旧客户端行为不变（随机 id）。
  // 键绑主体+会话（dot 复核 #797③）：跨用户/跨会话同 saveId 不碰撞；
  // 请求摘要随行落库，同键异内容在事务内拒绝——绝不静默覆盖别人的已保存内容。
  const embeddingText = buildResourceEmbeddingText(draft);

  const statements = [
    "BEGIN TRANSACTION;",
    // session 必须存在且 open；否则整个事务回滚，不留半个资源。
    // array::union 去重——幂等重试同 resource_id 不会在数组里出现两次。
    "LET $updated = UPDATE ONLY $session_id SET created_resources = array::union(created_resources, [$resource_id]) WHERE status = 'open';",
    `IF $updated = NONE { THROW "${SESSION_NOT_OPEN}" };`,
    // 同键异内容拒绝（事务内判定，与写入同生共死）：行存在且摘要不同即冲突。
    // 同内容重放摘要相同，放行后由原位更新产出与首次相同的结果。
    // FROM ONLY 返回单对象或 NONE（非数组）——摘要么缺失要么标量。
    "LET $existing_row = (SELECT id, save_digest FROM ONLY $resource_id);",
    `IF $existing_row != NONE AND $save_digest != NONE AND ($existing_row.save_digest = NONE OR $existing_row.save_digest != $save_digest) { THROW "${SAVE_ID_CONFLICT}" };`,
    // INSERT ON DUPLICATE：幂等重试原地更新同一行，而非 CREATE ONLY 冲突报错或重复建行。
    "INSERT INTO resource_item $resource_insert ON DUPLICATE KEY UPDATE " +
      "resource_type = $resource_content.resource_type, title = $resource_content.title, " +
      "summary = $resource_content.summary, source_url = $resource_content.source_url, " +
      "source_title = $resource_content.source_title, evidence = $resource_content.evidence, " +
      "tags = $resource_content.tags, structured_payload = $resource_content.structured_payload, " +
      "quality = $resource_content.quality, confidence = $resource_content.confidence, " +
      "source_trust = $resource_content.source_trust, content_hash = $resource_content.content_hash, " +
      "evidence_hash = $resource_content.evidence_hash, source_hash = $resource_content.source_hash, " +
      "save_digest = $resource_content.save_digest;",
  ];
  const binds: Record<string, unknown> = {
    session_id: new StringRecordId(sessionId),
    resource_id: resourceId,
    resource_content: {
      resource_type: draft.resourceType,
      title: draft.title,
      summary: draft.summary,
      source_url: draft.sourceUrl,
      source_title: draft.sourceTitle,
      evidence: draft.evidence,
      tags: draft.tags,
      structured_payload: draft.structuredPayload,
      quality: draft.quality,
      confidence: draft.confidence,
      source_trust: draft.sourceTrust,
      ...duplicateHashes(draft),
      ...(saveDigest ? { save_digest: saveDigest } : {}),
    },
  };
  binds.save_digest = saveDigest;
  binds.resource_insert = [{ id: resourceId, ...(binds.resource_content as Record<string, unknown>) }];

  if (profile && vector) {
    statements.push(
      "INSERT INTO resource_embedding $embedding_content ON DUPLICATE KEY UPDATE " +
        "vector = $embedding_content.vector, status = 'indexed', " +
        "embedding_text_hash = $embedding_content.embedding_text_hash, indexed_at = time::now();",
    );
    binds.embedding_content = {
      resource: resourceId,
      profile_key: createEmbeddingProfileKey(profile),
      provider: profile.provider,
      model: profile.model,
      dimensions: profile.dimensions,
      profile_version: profile.version,
      // Must match the raw text re-computed inside PRIVATE_VECTOR_QUERY
      // (crypto::sha256 over the joined UTF-8 string, not a JSON literal).
      embedding_text_hash: createHash("sha256").update(embeddingText, "utf8").digest("hex"),
      vector,
      status: "indexed",
      indexed_at: new Date(),
    };
  }
  statements.push("COMMIT TRANSACTION;");

  try {
    await deps.checkWritable?.();
    await deps.session.query(statements.join("\n"), binds);
  } catch (error) {
    const message = errorMessage(error);
    if (message.includes(SESSION_NOT_OPEN)) {
      yield { kind: "error", stage: "session-updated", message: "research session 不存在或已结束" };
    } else if (message.includes(SAVE_ID_CONFLICT)) {
      yield { kind: "error", stage: "persisting", message: "同一保存键的内容已变化：请重新编辑后再保存（原内容不会被覆盖）" };
    } else {
      yield { kind: "error", stage: "persisting", message };
    }
    return;
  }

  yield { kind: "session-updated", sessionId, resourceId: resourceId.toString() };
  yield {
    kind: "done",
    resourceId: resourceId.toString(),
    embeddingStatus: profile ? "indexed" : "disabled",
  };
}
