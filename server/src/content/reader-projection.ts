import { DateTime, RecordId, StringRecordId } from "surrealdb";
import { toIsoDateTimeString, toSurrealNone } from "../db/surreal-values";
import type { ContentProjectionClient } from "./reader-session";
import type { ContentReaderProjectionWrite, ContentReaderTarget } from "./reader-exchange";

type Row = Record<string, unknown>;
type ProjectionQueryClient = { query(sql: string, params?: Record<string, unknown>): PromiseLike<unknown> };

const asString = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);
const recordId = (value: unknown): string | null => (value == null ? null : String(value));
const secondsOf = (value: unknown): number | null => {
  const iso = toIsoDateTimeString(value);
  return iso === null ? null : Math.floor(Date.parse(iso) / 1000);
};
const stringsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/**
 * 由 content_projection_sync 受限会话读取一条公开指针的事实快照。
 * 事实只含门禁所需字段，不读正文；任一部分缺失返回 null（由调用方 fail closed）。
 */
export async function fetchContentReaderTarget(
  db: ProjectionQueryClient,
  publicId: string,
): Promise<ContentReaderTarget | null> {
  const result = await db.query(
    `
    LET $v = (SELECT id, item, source FROM content_version WHERE public_id = $pid LIMIT 1)[0];
    IF $v = NONE { RETURN NONE; };
    LET $item = (SELECT id, publication_status FROM content_item WHERE id = $v.item LIMIT 1)[0];
    IF $item = NONE { RETURN NONE; };
    LET $src = (SELECT id, status FROM content_source WHERE id = $v.source LIMIT 1)[0];
    LET $lic = (SELECT id, allowed_actions, effective_from, effective_until, \`revision\`
      FROM source_license_revision WHERE source = $v.source ORDER BY \`revision\` DESC LIMIT 1)[0];
    LET $bind = (SELECT collections FROM content_collection_binding WHERE item = $v.item LIMIT 1)[0];
    RETURN {
      version: $v.id,
      item: $v.item,
      source_status: $src.status ?? "inactive",
      publication_status: $item.publication_status ?? "unknown",
      license: $lic.id,
      license_actions: $lic.allowed_actions ?? [],
      license_from: $lic.effective_from,
      license_until: $lic.effective_until,
      collections: $bind.collections ?? []
    };
    `,
    { pid: publicId },
  );
  const row = (Array.isArray(result) ? result.at(-1) : result) as Row | null | undefined;
  return decodeContentReaderTarget(row);
}

function decodeContentReaderTarget(row: Row | null | undefined): ContentReaderTarget | null {
  if (!row || typeof row !== "object") return null;
  const versionId = recordId(row.version);
  const itemId = recordId(row.item);
  if (!versionId || !itemId) return null;
  return {
    versionId,
    itemId,
    licenseId: recordId(row.license) ?? "",
    sourceActive: row.source_status === "active",
    publicationStatus: asString(row.publication_status) ?? "unknown",
    collectionKeys: stringsOf(row.collections),
    licenseFromSeconds: secondsOf(row.license_from),
    licenseUntilSeconds: secondsOf(row.license_until),
    licenseActions: stringsOf(row.license_actions),
  };
}

const MAX_CATALOG_TARGETS = 5000;

export type ContentReaderCatalog = {
  publishedCollectionKeys: readonly string[];
  targets: Array<{ publicId: string; target: ContentReaderTarget }>;
};

export async function fetchContentReaderCatalogTargets(
  db: ProjectionQueryClient,
  collections: readonly string[],
): Promise<ContentReaderCatalog> {
  if (collections.length === 0) return { publishedCollectionKeys: [], targets: [] };
  const result = await db.query(`
    LET $published_bindings = SELECT item, collections FROM content_collection_binding
      WHERE array::len(array::intersect(collections, $collections)) > 0 AND item.publication_status = "published";
    LET $bound_items = $published_bindings.item;
    LET $candidates = SELECT id, version FROM content_publication_projection
      WHERE item IN $bound_items AND item.publication_status = "published" AND item.current_version = version
      ORDER BY id LIMIT ${MAX_CATALOG_TARGETS + 1};
    LET $targets = SELECT id, version.public_id AS public_id, version, version.item AS item,
      version.item.publication_status AS publication_status, version.source.status AS source_status,
      (SELECT id, allowed_actions, effective_from, effective_until, \`revision\`
        FROM source_license_revision WHERE source = $parent.version.source
        ORDER BY \`revision\` DESC LIMIT 1)[0] AS latest_license,
      (SELECT VALUE collections FROM content_collection_binding WHERE item = $parent.version.item LIMIT 1)[0] AS collections
      FROM $candidates ORDER BY id;
    RETURN {
      published_collections: array::intersect(array::flatten($published_bindings.collections), $collections),
      targets: $targets
    };
  `, { collections: [...collections] });
  const catalog = (Array.isArray(result) ? result.at(-1) : undefined) as Row | undefined;
  const candidates = catalog?.targets;
  const published = catalog?.published_collections;
  if (!Array.isArray(candidates) || !Array.isArray(published) || published.some(key => typeof key !== "string")) {
    throw new Error("content catalog targets unavailable");
  }
  if (candidates.length > MAX_CATALOG_TARGETS) throw new Error("content catalog exceeds safe target bound");
  const targets = candidates.flatMap((row: Row) => {
    if (typeof row.public_id !== "string") throw new Error("content catalog has no public pointer");
    const license = row.latest_license as Row | undefined;
    const target = decodeContentReaderTarget({ ...row, license: license?.id, license_actions: license?.allowed_actions,
      license_from: license?.effective_from, license_until: license?.effective_until });
    return target ? [{ publicId: row.public_id, target }] : [];
  });
  return { publishedCollectionKeys: published, targets };
}

const AUTHORITY_GENERATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** 从同一授权事实库只读代际，不调和权益、不续租、不写投影。 */
export async function fetchContentEntitlementAuthority(
  db: ProjectionQueryClient,
  workspaceDb: string,
): Promise<{ generation: string; revision: number; digest: string } | null> {
  const result = await db.query(
    "SELECT <string>generation AS generation, revision, digest FROM $authority LIMIT 1;",
    { authority: new RecordId("content_entitlement_authority", [workspaceDb]) },
  );
  const row = Array.isArray(result) && Array.isArray(result[0]) ? result[0][0] as Row | undefined : undefined;
  const generation = row?.generation;
  const revision = typeof row?.revision === "bigint" ? Number(row.revision) : row?.revision;
  const digest = row?.digest;
  if (typeof generation !== "string" || !AUTHORITY_GENERATION.test(generation)
    || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1
    || typeof digest !== "string" || !digest.startsWith("sha256:")) return null;
  return { generation, revision, digest };
}

export type ContentReaderFacts = ContentReaderTarget & { publicId: string | null; bodySha256: string | null };

/**
 * 与 fetchContentReaderTarget 同一事实面，但按版本记录 ID 直取并带回 body_sha256：
 * 交付复核（recover/WS 补取）只需要既有 versionId，不经目录扫描也不签发租约。
 */
export async function fetchContentReaderFactsByVersion(
  db: ContentProjectionClient,
  versionId: string,
): Promise<ContentReaderFacts | null> {
  const result = await db.query(
    `
    LET $v = (SELECT id, item, source, public_id, body_sha256 FROM content_version WHERE id = $version LIMIT 1)[0];
    IF $v = NONE { RETURN NONE; };
    LET $item = (SELECT id, publication_status FROM content_item WHERE id = $v.item LIMIT 1)[0];
    IF $item = NONE { RETURN NONE; };
    LET $src = (SELECT id, status FROM content_source WHERE id = $v.source LIMIT 1)[0];
    LET $lic = (SELECT id, allowed_actions, effective_from, effective_until, \`revision\`
      FROM source_license_revision WHERE source = $v.source ORDER BY \`revision\` DESC LIMIT 1)[0];
    LET $bind = (SELECT collections FROM content_collection_binding WHERE item = $v.item LIMIT 1)[0];
    RETURN {
      version: $v.id,
      item: $v.item,
      public_id: $v.public_id,
      body_sha256: $v.body_sha256,
      source_status: $src.status ?? "inactive",
      publication_status: $item.publication_status ?? "unknown",
      license: $lic.id,
      license_actions: $lic.allowed_actions ?? [],
      license_from: $lic.effective_from,
      license_until: $lic.effective_until,
      collections: $bind.collections ?? []
    };
    `,
    { version: new StringRecordId(versionId) },
  );
  const row = (Array.isArray(result) ? result.at(-1) : result) as Row | null | undefined;
  if (!row || typeof row !== "object") return null;
  const resolvedVersionId = recordId(row.version);
  const itemId = recordId(row.item);
  if (!resolvedVersionId || !itemId) return null;
  return {
    versionId: resolvedVersionId,
    itemId,
    licenseId: recordId(row.license) ?? "",
    sourceActive: row.source_status === "active",
    publicationStatus: asString(row.publication_status) ?? "unknown",
    collectionKeys: stringsOf(row.collections),
    licenseFromSeconds: secondsOf(row.license_from),
    licenseUntilSeconds: secondsOf(row.license_until),
    licenseActions: stringsOf(row.license_actions),
    publicId: asString(row.public_id),
    bodySha256: asString(row.body_sha256),
  };
}

// 换票与指针切换必须写同一代际行；只读取代际不能阻止并发事务提交旧投影。
const PROJECTION_SQL = `
BEGIN;
LET $authority = (SELECT * FROM ONLY $authorityId);
IF $generation = NONE {
  IF $authority != NONE { THROW "content-entitlement-changed"; };
} ELSE {
  IF $authority = NONE OR <string>$authority.generation != $generation
    OR $authority.revision != $revisionNumber OR $authority.digest != $digest {
    THROW "content-entitlement-changed";
  };
  LET $touched = (UPDATE ONLY $authorityId SET write_nonce = rand::uuid() RETURN VALUE write_nonce);
  IF $touched = NONE { THROW "content-entitlement-changed"; };
};
UPSERT $projectionId CONTENT {
  workspace_id: $workspaceId,
  revision: $revision,
  revision_number: $revisionNumber,
  digest: $digest,
  resolver_version: $resolverVersion,
  collections: $collections,
  content_actions: $contentActions,
  ai_actions: $aiActions,
  allowed_subjects: $allowedSubjects,
  confirmed_at: time::now(),
  confirmed_until: $confirmedUntil,
  status: "active"
};
UPSERT $gateId CONTENT {
  version: $version,
  item: $item,
  license: $license,
  workspace_id: $workspaceId,
  revision: $revision,
  actions: $gateActions,
  ai_actions: $gateAiActions,
  source_status: $sourceStatus,
  publication_status: $publicationStatus,
  license_from: $licenseFrom,
  license_until: $licenseUntil,
  license_actions: $licenseActions,
  collection_matched: $collectionMatched,
  allowed_subjects: $allowedSubjects,
  status: "active"
};
COMMIT;
`;

const MAX_ATTEMPTS = 3;

/**
 * 由 content_projection_sync 受限会话把一次成功换票投影到内容库。
 * 记录 ID 由 workspace（+version）派生：同 workspace 的重复/并发换票原子收敛到
 * 同一行 active 投影，同一内容版本收敛到同一行门禁；写失败整体回滚、不扩大访问。
 */
export async function writeContentReaderProjection(
  db: ProjectionQueryClient,
  write: ContentReaderProjectionWrite,
): Promise<void> {
  const params = {
    authorityId: new RecordId("content_entitlement_authority", [write.workspaceId]),
    generation: write.generation,
    projectionId: new RecordId("content_authorization_projection", [write.workspaceId]),
    gateId: new RecordId("content_read_gate", [write.workspaceId, write.versionId]),
    workspaceId: write.workspaceId,
    revision: write.revision,
    revisionNumber: write.revisionNumber,
    digest: write.digest,
    resolverVersion: write.resolverVersion,
    collections: [...write.collections],
    contentActions: [...write.contentActions],
    aiActions: [...write.aiActions],
    allowedSubjects: [...write.allowedSubjects],
    confirmedUntil: new DateTime(new Date(write.confirmedUntilSeconds * 1000)),
    version: new StringRecordId(write.versionId),
    item: new StringRecordId(write.itemId),
    license: new StringRecordId(write.licenseId),
    gateActions: [...write.gateActions],
    gateAiActions: [...write.gateAiActions],
    sourceStatus: write.sourceStatus,
    publicationStatus: write.publicationStatus,
    licenseFrom: new DateTime(new Date(write.licenseFromSeconds * 1000)),
    licenseUntil: toSurrealNone(
      write.licenseUntilSeconds === null ? null : new DateTime(new Date(write.licenseUntilSeconds * 1000)),
    ),
    licenseActions: [...write.licenseActions],
    collectionMatched: true,
  };
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      await db.query(PROJECTION_SQL, params);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
