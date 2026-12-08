import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { RecordId, Surreal } from "surrealdb";
import { z } from "zod";
import type { PaddleConfig, PaddleFetcher } from "../../src/billing/paddle-api";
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

type PriceMapOptions = PaddleConfig & { namespace: string; apply?: boolean; fetcher?: PaddleFetcher };

type StoredPrice = { id: RecordId; price_code: string; product_revision: RecordId };
type ReceiptRow = {
  planCode: string;
  priceId: string;
  productRevision: string;
  status: "insert" | "exists" | "conflict";
  previous?: { planCode: string | null; productRevision: string | null };
};

class PriceMapError extends Error {}

const priceIdPattern = /^pri_[a-z0-9]{26}$/u;
const paddlePrice = z.object({
  id: z.string().regex(priceIdPattern),
  custom_data: z.object({ plan_code: z.string().optional() }).nullish(),
});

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
    if (typeof priceId !== "string" || !priceIdPattern.test(priceId)) {
      throw new PriceMapError(`${planCode} 的价格 ID 格式无效`);
    }
    if (priceIds.has(priceId)) throw new PriceMapError(`${planCode} 的价格 ID 已用于另一条输入映射`);
    priceIds.add(priceId);
    return { planCode, priceId, revision: planCode.startsWith("team_") ? "hosted_team_v1" : "hosted_business_v1" };
  });
}

async function assertPaddlePrices(config: PaddleConfig, prices: readonly HostedPrice[], fetcher: PaddleFetcher): Promise<void> {
  const prefix = config.environment === "sandbox" ? "pdl_sdbx_apikey_" : "pdl_live_apikey_";
  if (!config.apiKey.startsWith(prefix) || config.apiKey.length === prefix.length || /\s/u.test(config.apiKey)) {
    throw new PriceMapError("请配置与目标 Paddle 环境匹配且具备 price.read 权限的 API key");
  }

  const remoteCodes = new Map<string, string | undefined>();
  try {
    const { paddlePages } = await import("../../src/billing/paddle-api");
    const pages = paddlePages(config, "/prices", {
      id: prices.map(({ priceId }) => priceId).join(","),
      status: "active,archived",
    }, paddlePrice, fetcher, AbortSignal.timeout(30_000));
    for await (const page of pages) {
      for (const item of page) remoteCodes.set(item.id, item.custom_data?.plan_code);
    }
  } catch {
    throw new PriceMapError("无法读取目标 Paddle 价格目录，请核对环境、网络和 price.read 权限");
  }

  const unmatched = prices.findIndex(({ planCode, priceId }) => remoteCodes.get(priceId) !== planCode);
  if (unmatched >= 0) throw new PriceMapError(`第 ${unmatched + 1} 项的价格与目标 Paddle 环境中的套餐键不匹配`);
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
  prices: readonly HostedPrice[],
  { environment, apiKey, namespace, apply = false, fetcher = fetch }: PriceMapOptions,
) {
  await assertPaddlePrices({ environment, apiKey }, prices, fetcher);
  const desired = prices.map(({ planCode, priceId, revision }) => ({
    id: new RecordId("paddle_hosted_product_price", [environment, priceId]),
    planCode,
    priceId,
    revision: new RecordId("product_plan_revision", revision),
  }));
  const ids = desired.map(({ id }) => id);
  const revisions = [...new Set(prices.map(({ revision }) => revision))].map((revision) => new RecordId("product_plan_revision", revision));
  const tx = apply ? await db.beginTransaction() : undefined;
  // WS 的 USE 可能隐式创建范围。apply 只在可取消的事务内选库；
  // dry-run 的 HTTP 请求已经绑定目标范围，无需提交任何 USE。
  const session: QuerySession = tx ? {
    async query<T extends unknown[]>(statement: string, params?: Record<string, unknown>): Promise<T> {
      const [, ...results] = await tx.query<[unknown, ...T]>(
        `USE NS $priceMapNamespace DB _system;
${statement}`, { ...params, priceMapNamespace: namespace },
      );
      return results;
    },
  } : db;
  try {
    const [schema] = await session.query<[{ fields: Record<string, unknown> }]>("INFO FOR TABLE paddle_hosted_product_price;");
    if (!schema?.fields || !Object.hasOwn(schema.fields, "price_code") || !Object.hasOwn(schema.fields, "product_revision")) {
      throw new PriceMapError("系统库缺少托管价格映射表的字段，请先应用迁移 066");
    }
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
        await session.query("UPSERT $id SET price_code = $planCode, product_revision = $revision RETURN NONE;", { id, planCode, revision });
      }
      const after = await readPrices(session, ids);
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

export async function runHostedPriceMap(
  prices: readonly HostedPrice[],
  { databaseUrl, authentication, ...options }: PriceMapOptions & {
    databaseUrl: string;
    authentication: { username: string; password: string };
  },
) {
  const { apply, namespace } = options;
  const url = new URL(databaseUrl);
  if (!apply && url.protocol === "ws:") url.protocol = "http:";
  if (!apply && url.protocol === "wss:") url.protocol = "https:";
  const db = new Surreal();
  try {
    await db.connect(url, {
      reconnect: false,
      authentication,
      ...(apply ? {} : { namespace, database: "_system" }),
    });
    return await syncHostedPriceMap(db, prices, options);
  } finally {
    await db.close().catch(() => undefined);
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
  const { env } = await import("../../src/env");
  const environment = values.env;
  if (env.PADDLE_ENVIRONMENT && env.PADDLE_ENVIRONMENT !== environment) {
    throw new PriceMapError("--env 须与当前 PADDLE_ENVIRONMENT 一致");
  }
  const apiKey = process.env.PADDLE_PRICE_MAP_API_KEY || env.PADDLE_API_KEY;
  if (!apiKey) throw new PriceMapError("请提供具备 price.read 权限的目标环境 Paddle API key");

  return runHostedPriceMap(prices, {
    environment, apiKey, apply: values.apply, namespace: env.SURREAL_NS,
    databaseUrl: env.SURREAL_URL,
    authentication: { username: env.SURREAL_ROOT_USER, password: env.SURREAL_ROOT_PASS },
  });
}

if (import.meta.main) {
  try {
    console.info(JSON.stringify(await main(), null, 2));
  } catch (error) {
    console.error(error instanceof PriceMapError ? error.message : "Paddle 托管价格映射操作失败");
    process.exitCode = 1;
  }
}
