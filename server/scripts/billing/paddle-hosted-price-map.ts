import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { RecordId } from "surrealdb";
import type { PaddleEnvironment } from "../../src/billing/paddle-api";
import { paddleCatalog } from "./paddle-catalog";

const hostedPlanCodes: ReadonlySet<string> = new Set(paddleCatalog
  .filter((product) => product.plan_code === "team" || product.plan_code === "business")
  .flatMap((product) => product.prices.map((price) => price.plan_code)));

type HostedPrice = {
  planCode: string;
  priceId: string;
  revision: "hosted_team_v1" | "hosted_business_v1";
};

type QuerySession = {
  query<T extends unknown[]>(statement: string, params?: Record<string, unknown>): PromiseLike<T>;
};

type PriceMapDatabase = QuerySession & {
  beginTransaction(): Promise<QuerySession & { commit(): Promise<void>; cancel(): Promise<void> }>;
};

type StoredPrice = { id: RecordId; price_code: string; product_revision: RecordId };
type ReceiptRow = {
  planCode: string;
  priceId: string;
  productRevision: string;
  status: "insert" | "exists" | "conflict";
  previous?: { planCode: string | null; productRevision: string | null };
};

class PriceMapError extends Error {}

export function parseHostedPriceMap(raw: string): HostedPrice[] {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new PriceMapError("价格映射文件不是合法 JSON");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data) || Object.keys(data).length === 0) {
    throw new PriceMapError("价格映射文件须为包含至少一条映射的 JSON 对象");
  }

  const priceIds = new Set<string>();
  return Object.entries(data as Record<string, unknown>).map(([planCode, priceId], index) => {
    if (!hostedPlanCodes.has(planCode)) throw new PriceMapError(`第 ${index + 1} 项包含未知的托管价格键`);
    if (typeof priceId !== "string" || !/^pri_[a-z0-9]+$/u.test(priceId)) {
      throw new PriceMapError(`${planCode} 的价格 ID 格式无效`);
    }
    if (priceIds.has(priceId)) throw new PriceMapError(`${planCode} 的价格 ID 已用于另一条输入映射`);
    priceIds.add(priceId);
    return { planCode, priceId, revision: planCode.startsWith("team_") ? "hosted_team_v1" : "hosted_business_v1" };
  });
}

async function readPrices(session: QuerySession, ids: RecordId[]): Promise<Map<string, StoredPrice>> {
  const [stored] = await session.query<[StoredPrice[]]>(
    "SELECT id, price_code, product_revision FROM $ids;", { ids },
  );
  return new Map(stored.map((price) => [String(price.id), price]));
}

function matchesPrice(current: StoredPrice | undefined, planCode: string, revision: RecordId): boolean {
  return current?.price_code === planCode && String(current.product_revision) === String(revision);
}

export async function syncHostedPriceMap(
  db: PriceMapDatabase,
  environment: PaddleEnvironment,
  prices: readonly HostedPrice[],
  apply = false,
) {
  // 防止在未迁移的系统库上由 root 隐式创建无 schema 的表。
  const [schema] = await db.query<[{ fields: Record<string, unknown> }]>("INFO FOR TABLE paddle_hosted_product_price;");
  if (!schema?.fields || !Object.hasOwn(schema.fields, "price_code") || !Object.hasOwn(schema.fields, "product_revision")) {
    throw new PriceMapError("系统库缺少托管价格映射表的字段，请先应用迁移 066");
  }
  const desired = prices.map(({ planCode, priceId, revision }) => ({
    id: new RecordId("paddle_hosted_product_price", [environment, priceId]),
    planCode,
    priceId,
    revision: new RecordId("product_plan_revision", revision),
  }));
  const ids = desired.map(({ id }) => id);
  const revisions = [...new Set(prices.map(({ revision }) => revision))].map((revision) => new RecordId("product_plan_revision", revision));
  const tx = apply ? await db.beginTransaction() : undefined;
  const session = tx ?? db;
  try {
    const [published] = await session.query<[{ id: RecordId }[]]>(
      "SELECT id FROM $revisions WHERE published_at != NONE;", { revisions },
    );
    const publishedIds = new Set(published.map(({ id }) => String(id)));
    if (!revisions.every((revision) => publishedIds.has(String(revision)))) {
      throw new PriceMapError("目标托管套餐修订缺失或尚未发布，请核对迁移 065");
    }

    const before = await readPrices(session, ids);
    const rows = desired.map(({ id, planCode, priceId, revision }): ReceiptRow => {
      const current = before.get(String(id));
      const row = { planCode, priceId, productRevision: String(revision) };
      if (!current) return { ...row, status: "insert" };
      if (matchesPrice(current, planCode, revision)) return { ...row, status: "exists" };
      const previousRevision = String(current.product_revision);
      return { ...row, status: "conflict", previous: {
        planCode: hostedPlanCodes.has(current.price_code) ? current.price_code : null,
        productRevision: /^product_plan_revision:hosted_(team|business)_v[1-9][0-9]*$/u.test(previousRevision) ? previousRevision : null,
      } };
    });

    if (tx) {
      for (const { id, planCode, revision } of desired) {
        if (matchesPrice(before.get(String(id)), planCode, revision)) continue;
        await tx.query("UPSERT $id SET price_code = $planCode, product_revision = $revision RETURN NONE;", { id, planCode, revision });
      }
      const after = await readPrices(tx, ids);
      if (!desired.every(({ id, planCode, revision }) => matchesPrice(after.get(String(id)), planCode, revision))) {
        throw new PriceMapError("回读结果与计划不一致，本次事务未提交");
      }
      await tx.commit();
    }
    return { environment, mode: apply ? "apply" : "dry-run", verified: apply, rows };
  } catch (error) {
    await tx?.cancel().catch(() => undefined);
    throw error;
  }
}

const usage = "请提供 --env sandbox|production --file <json>，写入时加 --apply";

async function main() {
  const { values } = (() => {
    try {
      return parseArgs({ options: {
        env: { type: "string" },
        file: { type: "string" },
        apply: { type: "boolean", default: false },
      } });
    } catch {
      throw new PriceMapError(usage);
    }
  })();
  if ((values.env !== "sandbox" && values.env !== "production") || !values.file) {
    throw new PriceMapError(usage);
  }
  const raw = await readFile(values.file, "utf8").catch(() => { throw new PriceMapError("无法读取价格映射文件"); });
  const prices = parseHostedPriceMap(raw);
  const root = await import("../../src/db/root-connection");
  try {
    // root 主会话固定连接 _system，静默模式保留标准输出作为 JSON 回执。
    await root.initRootConnection({ quiet: true, requireExistingSystemDatabase: true });
    const db = root.getRootConnection();
    return await syncHostedPriceMap(db, values.env, prices, values.apply);
  } finally {
    await root.closeRootConnection();
  }
}

if (import.meta.main) {
  try {
    console.info(JSON.stringify(await main(), null, 2));
  } catch (error) {
    console.error(error instanceof PriceMapError ? error.message : "Paddle 托管价格映射操作失败");
    process.exitCode = 1;
  }
}
