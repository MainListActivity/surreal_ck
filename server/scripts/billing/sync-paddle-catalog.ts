import { isDeepStrictEqual } from "node:util";
import { paddleCatalog } from "./paddle-catalog";
import type { CatalogProduct } from "./paddle-catalog";

const environments = {
  sandbox: { baseUrl: "https://sandbox-api.paddle.com", keyPrefix: "pdl_sdbx_apikey_" },
  production: { baseUrl: "https://api.paddle.com", keyPrefix: "pdl_live_apikey_" },
} as const;

const idPatterns = { products: /^pro_[a-z\d]{26}$/, prices: /^pri_[a-z\d]{26}$/ };
type Collection = keyof typeof idPatterns;
type Fields = Record<string, unknown>;

interface PaddleEntity {
  readonly id: string;
  readonly planCode: string | null;
  readonly fields: Fields;
}

type WriteChange =
  | { action: "create"; id: null; payload: Fields }
  | { action: "update"; id: string; payload: Fields };
type Change = WriteChange | { action: "unchanged"; id: string } | { action: "pending"; id: null };
type CatalogMapping = Record<string, { product_id: string | null; price_id?: string | null }>;

interface SyncOptions {
  apply?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  fetcher?: (url: URL, init: RequestInit) => Promise<Response>;
  report?: (line: string) => void;
}

function readConfig(env: NonNullable<SyncOptions["env"]>) {
  const environment = env.PADDLE_ENVIRONMENT ?? "sandbox";
  if (environment !== "sandbox" && environment !== "production") {
    throw new Error("PADDLE_ENVIRONMENT 仅接受 sandbox 或 production");
  }
  const { baseUrl, keyPrefix } = environments[environment];
  const apiKey = env.PADDLE_API_KEY;
  if (!apiKey) throw new Error("需要在环境变量 PADDLE_API_KEY 中提供 Paddle API key");
  if (!apiKey.startsWith(keyPrefix) || apiKey.length === keyPrefix.length || /\s/.test(apiKey)) {
    throw new Error(`PADDLE_API_KEY 与 ${environment} 环境不匹配，需要 ${keyPrefix} 前缀`);
  }
  return { environment, baseUrl, apiKey };
}

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readEntity(value: unknown, collection: Collection): PaddleEntity {
  if (!isRecord(value) || typeof value.id !== "string" || !idPatterns[collection].test(value.id)
    || (value.status !== "active" && value.status !== "archived")
    || (value.custom_data !== null && !isRecord(value.custom_data))) {
    throw new Error(`Paddle ${collection} 返回了无效的实体`);
  }
  if (collection === "prices" && (typeof value.product_id !== "string" || !idPatterns.products.test(value.product_id))) {
    throw new Error(`Paddle 价格 ${value.id} 缺少有效的 product_id`);
  }
  const planCode = value.custom_data?.plan_code;
  return { id: value.id, planCode: typeof planCode === "string" ? planCode : null, fields: value };
}

function createPaddleClient(
  { baseUrl, apiKey }: ReturnType<typeof readConfig>,
  fetcher: NonNullable<SyncOptions["fetcher"]>,
) {
  async function request(
    url: URL,
    method: "GET" | "POST" | "PATCH",
    write?: { code: string; payload: Fields },
  ): Promise<Fields> {
    const operation = `Paddle ${method} ${url.pathname}${write ? ` (${write.code})` : ""}`;
    let response: Response;
    try {
      response = await fetcher(url, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Paddle-Version": "1",
          "Content-Type": "application/json",
        },
        body: write === undefined ? undefined : JSON.stringify(write.payload),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error(`${operation} 请求失败`);
    }
    const result: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const code = isRecord(result) && isRecord(result.error) ? result.error.code : undefined;
      const detail = typeof code === "string" && /^[a-z][a-z_]+$/.test(code) && !code.includes(apiKey) ? ` (${code})` : "";
      throw new Error(`${operation} 返回 HTTP ${response.status}${detail}`);
    }
    if (!isRecord(result)) throw new Error(`${operation} 返回了无效的 JSON`);
    return result;
  }

  async function list(collection: Collection): Promise<PaddleEntity[]> {
    const path = `/${collection}`;
    let url = new URL(`${path}?status=active,archived&per_page=200`, baseUrl);
    const entities: PaddleEntity[] = [];
    const visited = new Set<string>();

    while (url.origin === baseUrl && url.pathname === path && !url.username && !url.password && !visited.has(url.href)) {
      visited.add(url.href);
      const { data, meta } = await request(url, "GET");
      const pagination = isRecord(meta) ? meta.pagination : undefined;
      if (!Array.isArray(data) || !isRecord(pagination) || typeof pagination.has_more !== "boolean") {
        throw new Error(`Paddle ${collection} 返回了无效的分页数据`);
      }
      entities.push(...data.map((item: unknown) => readEntity(item, collection)));
      if (!pagination.has_more) return entities;

      const next = pagination.next;
      const nextUrl = typeof next === "string" && URL.canParse(next, baseUrl) ? new URL(next, baseUrl) : null;
      if (!nextUrl) break;
      url = nextUrl;
    }
    throw new Error(`Paddle ${collection} 返回了无效或重复的分页链接`);
  }

  async function write(collection: Collection, planCode: string, change: WriteChange, productId?: string): Promise<string> {
    const url = new URL(`/${collection}`, baseUrl);
    let { payload } = change;
    if (change.action === "update") {
      url.pathname += `/${change.id}`;
    } else if (productId !== undefined) {
      payload = { ...payload, product_id: productId };
    }
    const { data } = await request(url, change.action === "create" ? "POST" : "PATCH", { code: planCode, payload });
    const saved = readEntity(data, collection);
    if (saved.planCode !== planCode || saved.fields.status !== "active"
      || (change.id !== null && saved.id !== change.id)
      || (productId !== undefined && saved.fields.product_id !== productId)) {
      throw new Error(`Paddle ${collection} 返回的实体与 ${planCode} 的写入计划不一致`);
    }
    return saved.id;
  }

  return { list, write };
}

function indexManaged(entities: readonly PaddleEntity[], codes: readonly string[], reportExtra: (id: string) => void) {
  const managed = new Map<string, PaddleEntity>();
  const expectedCodes = new Set(codes);
  for (const entity of entities) {
    const code = entity.planCode;
    if (code === null || !expectedCodes.has(code)) {
      reportExtra(entity.id);
      continue;
    }
    const existing = managed.get(code);
    if (existing) throw new Error(`Paddle plan_code ${code} 重复（${existing.id}、${entity.id}）`);
    managed.set(code, entity);
  }
  return managed;
}

function planChange(code: string, fields: Fields, existing: PaddleEntity | undefined): Change {
  if (!existing) return { action: "create", id: null, payload: { ...fields, custom_data: { plan_code: code } } };

  const payload: Fields = {};
  for (const [field, desired] of Object.entries({ ...fields, status: "active" })) {
    if (!isDeepStrictEqual(existing.fields[field], desired)) payload[field] = desired;
  }
  return Object.keys(payload).length > 0
    ? { action: "update", id: existing.id, payload }
    : { action: "unchanged", id: existing.id };
}

function describe(change: Change): string {
  switch (change.action) {
    case "pending": return "pending（待确认商品 tax_category）";
    case "unchanged": return `unchanged ${change.id}`;
    case "create": return `create ${JSON.stringify(change.payload)}`;
    case "update": return `update ${change.id} ${JSON.stringify(change.payload)}`;
  }
}

export async function syncPaddleCatalog({
  apply = false,
  env = process.env,
  fetcher = fetch,
  report = console.error,
}: SyncOptions = {}): Promise<CatalogMapping> {
  const config = readConfig(env);
  const catalog: readonly CatalogProduct[] = paddleCatalog;
  const productCodes = catalog.map((product) => product.plan_code);
  const priceCodes = catalog.flatMap((product) => product.prices.map((price) => price.plan_code));
  const codes = [...productCodes, ...priceCodes];
  if (new Set(codes).size !== codes.length) throw new Error("目录中存在重复的 plan_code");

  const client = createPaddleClient(config, fetcher);
  report(`Paddle ${config.environment} ${apply ? "apply" : "dry-run"}`);
  const [remoteProducts, remotePrices] = await Promise.all([client.list("products"), client.list("prices")]);
  const products = indexManaged(remoteProducts, productCodes, (id) => report(`extra product ${id}`));
  const prices = indexManaged(remotePrices, priceCodes, (id) => report(`extra price ${id}`));

  const pending = { action: "pending", id: null } as const;
  const plan = catalog.map(({ plan_code: code, prices: definitions, ...fields }) => {
    const existing = products.get(code);
    const change = fields.tax_category === null ? pending : planChange(code, fields, existing);
    const plannedPrices = definitions.map(({ plan_code: priceCode, ...price }) => {
      const saved = prices.get(priceCode);
      if (saved && saved.fields.product_id !== existing?.id) {
        // Paddle 的 PATCH /prices/{id} 不支持迁移到另一个商品。
        throw new Error(`Paddle 价格 ${priceCode}（${saved.id}）所属商品与目录中的 ${code} 不一致`);
      }
      const desired = { ...price, trial_period: null, unit_price_overrides: [] };
      return { code: priceCode, change: change.action === "pending" ? pending : planChange(priceCode, desired, saved) };
    });
    return { code, change, prices: plannedPrices };
  });

  for (const product of plan) {
    report(`product ${product.code} ${describe(product.change)}`);
    for (const price of product.prices) report(`  price ${price.code} ${describe(price.change)}`);
  }

  const mapping: CatalogMapping = {};
  for (const product of plan) {
    const productId = await resolveId("products", product.code, product.change);
    mapping[product.code] = { product_id: productId };
    for (const price of product.prices) {
      const priceId = await resolveId("prices", price.code, price.change, productId);
      mapping[price.code] = { product_id: productId, price_id: priceId };
    }
  }
  return mapping;

  async function resolveId(collection: Collection, code: string, change: Change, productId?: string | null) {
    if (!apply || change.action === "unchanged" || change.action === "pending") return change.id;
    if (productId === null) throw new Error(`无法同步 ${code}，尚无对应的 Paddle 商品 ID`);
    return client.write(collection, code, change, productId);
  }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.length > 1 || (args.length === 1 && args[0] !== "--apply")) {
      throw new Error("用法：bun run --no-env-file server/scripts/billing/sync-paddle-catalog.ts [--apply]");
    }
    const mapping = await syncPaddleCatalog({ apply: args[0] === "--apply" });
    console.log(JSON.stringify(mapping, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Paddle 商品目录同步失败");
    process.exitCode = 1;
  }
}
