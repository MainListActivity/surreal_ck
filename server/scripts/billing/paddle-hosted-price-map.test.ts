import { expect, test } from "bun:test";
import { RecordId } from "surrealdb";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PaddleFetcher } from "../../src/billing/paddle-api";
import { applySystemFixtureSchema, startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { parseHostedPriceMap, runHostedPriceMap, syncHostedPriceMap } from "./paddle-hosted-price-map";

const paddleId = (suffix: string) => `pri_${suffix.padStart(26, "0")}`;
const namespace = "fixture";
const revision = (id: string) => new RecordId("product_plan_revision", id);
const price = (environment: string, id: string) => new RecordId("paddle_hosted_product_price", [environment, id]);

type PriceRow = { id: RecordId; price_code: string; product_revision: RecordId };

function database(rows: PriceRow[], options: { dropPlan?: string } = {}) {
  let stored = new Map(rows.map((row) => [String(row.id), row]));
  const queries: string[] = [];
  const transactions: string[] = [];

  function session(read: () => Map<string, PriceRow>) {
    return {
      async query<T extends unknown[]>(statement: string, params: Record<string, unknown> = {}): Promise<T> {
        queries.push(statement.split(" ")[0]!);
        if (statement.startsWith("INFO FOR TABLE")) {
          return [{ fields: { price_code: "present", product_revision: "present" } }] as T;
        }
        if (statement.startsWith("SELECT id FROM $revisions")) {
          return [(params.revisions as RecordId[]).map((id) => ({ id }))] as T;
        }
        if (statement.startsWith("SELECT id, price_code")) {
          return [(params.ids as RecordId[]).map((id) => read().get(String(id))).filter(Boolean)] as T;
        }
        if (statement.startsWith("UPSERT")) {
          if (params.planCode !== options.dropPlan) read().set(String(params.id), {
            id: params.id as RecordId,
            price_code: params.planCode as string,
            product_revision: params.revision as RecordId,
          });
          return [] as unknown as T;
        }
        throw new Error("Unexpected statement");
      },
    };
  }

  return {
    ...session(() => stored),
    queries,
    transactions,
    rows: () => [...stored.values()],
    async beginTransaction() {
      transactions.push("begin");
      const pending = new Map(stored);
      const scoped = session(() => pending);
      return {
        async query<T extends unknown[]>(statement: string, params?: Record<string, unknown>): Promise<T> {
          const scope = "USE NS $priceMapNamespace DB _system;\n";
          expect(statement.startsWith(scope)).toBe(true);
          expect(params?.priceMapNamespace).toBe(namespace);
          return [null, ...await scoped.query(statement.slice(scope.length), params)] as T;
        },
        async commit() { transactions.push("commit"); stored = pending; },
        async cancel() { transactions.push("cancel"); },
      };
    },
  };
}

test("托管目录的六个价格键按前缀映射到 Team 和 Business 修订", () => {
  const prices = parseHostedPriceMap(JSON.stringify({
    team_usd_annual: paddleId("ta"),
    team_usd_monthly: paddleId("tm"),
    team_cny_annual_once: paddleId("tc"),
    business_usd_annual: paddleId("ba"),
    business_usd_monthly: paddleId("bm"),
    business_cny_annual_once: paddleId("bc"),
  }));
  expect(prices).toEqual([
    { planCode: "team_usd_annual", priceId: paddleId("ta"), revision: "hosted_team_v1" },
    { planCode: "team_usd_monthly", priceId: paddleId("tm"), revision: "hosted_team_v1" },
    { planCode: "team_cny_annual_once", priceId: paddleId("tc"), revision: "hosted_team_v1" },
    { planCode: "business_usd_annual", priceId: paddleId("ba"), revision: "hosted_business_v1" },
    { planCode: "business_usd_monthly", priceId: paddleId("bm"), revision: "hosted_business_v1" },
    { planCode: "business_cny_annual_once", priceId: paddleId("bc"), revision: "hosted_business_v1" },
  ]);
});

test("拒绝目录之外的套餐键、无效价格 ID 和输入内重复使用的价格 ID", () => {
  expect(() => parseHostedPriceMap('{"team_usd_weekly":"pri_fixture"}')).toThrow("未知的托管价格键");
  expect(() => parseHostedPriceMap('{"pc_license_usd":"pri_fixture"}')).toThrow("未知的托管价格键");
  expect(() => parseHostedPriceMap('{"team_usd_annual":"pro_fixture"}')).toThrow("价格 ID 格式无效");
  expect(() => parseHostedPriceMap(JSON.stringify({ team_usd_annual: paddleId("same"), business_usd_annual: paddleId("same") }))).toThrow("已用于另一条输入映射");
  expect(() => parseHostedPriceMap('{"team_usd_annual":"pri_short"}')).toThrow("价格 ID 格式无效");
});

const input = parseHostedPriceMap(JSON.stringify({
  team_usd_annual: paddleId("add"),
  team_usd_monthly: paddleId("same"),
  business_usd_annual: paddleId("conflict"),
}));
const seed = [
  { id: price("sandbox", paddleId("other")), price_code: "business_usd_monthly", product_revision: revision("hosted_business_v1") },
  { id: price("production", paddleId("same")), price_code: "team_usd_monthly", product_revision: revision("hosted_team_v1") },
  { id: price("production", paddleId("conflict")), price_code: "team_usd_annual", product_revision: revision("hosted_team_v1") },
];

function paddleCatalogue(entries = input): PaddleFetcher {
  return async (url, request) => {
    expect(url.origin).toBe("https://api.paddle.com");
    expect(url.pathname).toBe("/prices");
    expect(url.searchParams.get("status")).toBe("active,archived");
    expect(url.searchParams.get("id")).toBe(input.map(({ priceId }) => priceId).join(","));
    expect(request).toMatchObject({ method: "GET", redirect: "error" });
    return Response.json({
      data: entries.map(({ planCode, priceId }) => ({
        id: priceId, status: "archived", custom_data: { plan_code: planCode },
      })),
      meta: { pagination: { has_more: false } },
    });
  };
}

function production(options: { apply?: boolean; fetcher?: PaddleFetcher; apiKey?: string } = {}) {
  return {
    namespace, environment: "production" as const, apiKey: "pdl_live_apikey_fixture",
    fetcher: paddleCatalogue(), ...options,
  };
}

test.each([["dry-run", false], ["apply", true]] as const)("%s 拒绝不在目标环境中的 ID，整批无数据库写入", async (_mode, apply) => {
  const db = database(seed);
  const fetcher = paddleCatalogue(input.slice(0, 2));
  await expect(syncHostedPriceMap(db, input, production({ apply, fetcher })))
    .rejects.toThrow("第 3 项的价格与目标 Paddle 环境中的套餐键不匹配");
  expect(db.queries).toEqual([]);
  expect(db.transactions).toEqual([]);
  expect(db.rows()).toEqual(seed);
});

test("ID 存在但目标 Paddle 价格的套餐键不匹配时拒绝整批", async () => {
  const db = database(seed);
  const fetcher = paddleCatalogue(input.map((entry, index) => index === 1
    ? { ...entry, planCode: "business_usd_monthly" }
    : entry));
  await expect(syncHostedPriceMap(db, input, production({ apply: true, fetcher })))
    .rejects.toThrow("第 2 项的价格与目标 Paddle 环境中的套餐键不匹配");
  expect(db.transactions).toEqual([]);
  expect(db.queries).toEqual([]);
});

test("拒发另一环境的凭证，网络错误也只返回固定提示", async () => {
  const db = database(seed);
  const sentinel = "pdl_sdbx_apikey_fixture-redact";
  let requested = false;
  const fetcher: PaddleFetcher = async () => { requested = true; throw new Error(sentinel); };
  const mismatch = await syncHostedPriceMap(db, input, production({ apiKey: sentinel, fetcher })).catch((error: unknown) => error);
  expect(String(mismatch)).toContain("与目标 Paddle 环境匹配");
  expect(String(mismatch)).not.toContain(sentinel);
  expect(requested).toBe(false);

  const failure = await syncHostedPriceMap(db, input, production({ fetcher })).catch((error: unknown) => error);
  expect(String(failure)).toContain("无法读取目标 Paddle 价格目录");
  expect(String(failure)).not.toContain(sentinel);
  expect(requested).toBe(true);
  expect(db.queries).toEqual([]);
});

test("默认 dry-run 只读目标环境，报告新增、已存在和冲突", async () => {
  const db = database(seed);
  const receipt = await syncHostedPriceMap(db, input, production());
  expect(receipt).toMatchObject({
    environment: "production", mode: "dry-run", verified: false,
    rows: [
      { planCode: "team_usd_annual", priceId: paddleId("add"), productRevision: "product_plan_revision:hosted_team_v1", status: "insert" },
      { planCode: "team_usd_monthly", priceId: paddleId("same"), status: "exists" },
      { planCode: "business_usd_annual", priceId: paddleId("conflict"), status: "conflict", previous: {
        planCode: "team_usd_annual", productRevision: "product_plan_revision:hosted_team_v1",
      } },
    ],
  });
  expect(db.queries).toEqual(["INFO", "SELECT", "SELECT"]);
  expect(db.transactions).toEqual([]);
  expect(db.rows()).toEqual(seed);
});

test("apply 一次事务用 UPSERT 新增和覆盖冲突，回读成功后重跑无需写入", async () => {
  const db = database(seed);
  const receipt = await syncHostedPriceMap(db, input, production({ apply: true }));
  expect(receipt).toMatchObject({ mode: "apply", verified: true });
  expect(db.queries.filter((query) => query === "UPSERT")).toHaveLength(2);
  expect(db.transactions).toEqual(["begin", "commit"]);
  expect(db.rows()).toContainEqual(seed[0]);
  expect(db.rows()).toContainEqual({
    id: price("production", paddleId("conflict")), price_code: "business_usd_annual", product_revision: revision("hosted_business_v1"),
  });
  const rerun = await syncHostedPriceMap(db, input, production({ apply: true }));
  expect(rerun.rows.map(({ status }) => status)).toEqual(["exists", "exists", "exists"]);
  expect(db.queries.filter((query) => query === "UPSERT")).toHaveLength(2);
});

test("回读校验失败取消整批写入", async () => {
  const db = database(seed, { dropPlan: "business_usd_annual" });
  await expect(syncHostedPriceMap(db, input, production({ apply: true }))).rejects.toThrow("回读结果与计划不一致");
  expect(db.transactions).toEqual(["begin", "cancel"]);
  expect(db.rows()).toEqual(seed);
});

test("冲突回执只显示可识别的套餐编码与修订", async () => {
  const db = database([{
    id: price("production", paddleId("add")), price_code: "fixture-invalid-field", product_revision: revision("fixture-invalid-field"),
  }]);
  const receipt = await syncHostedPriceMap(db, input, production());
  expect(receipt.rows[0]).toMatchObject({ status: "conflict", previous: { planCode: null, productRevision: null } });
  expect(JSON.stringify(receipt)).not.toContain("fixture-invalid-field");
});


test("CLI 拒绝和服务环境不同的 --env，且错误输出不含凭证", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paddle-price-map-"));
  try {
    const file = join(directory, "price-map.json");
    await writeFile(file, JSON.stringify({ team_usd_annual: paddleId("example") }));
    const script = fileURLToPath(new URL("./paddle-hosted-price-map.ts", import.meta.url));
    const preload = fileURLToPath(new URL("../../test/setup-env.ts", import.meta.url));
    const apiKey = "pdl_sdbx_apikey_fixture-redact";
    const webhook = "fixture-webhook-redact";
    const result = Bun.spawnSync([
      process.execPath, "--no-env-file", "--preload", preload, script, "--env", "production", "--file", file, "--apply",
    ], {
      env: { PADDLE_ENVIRONMENT: "sandbox", PADDLE_API_KEY: apiKey, PADDLE_WEBHOOK_SECRET: webhook },
    });
    const output = result.stdout.toString() + result.stderr.toString();
    expect(result.exitCode).toBe(1);
    expect(output).toContain("--env 须与当前 PADDLE_ENVIRONMENT 一致");
    expect(output).not.toContain(apiKey);
    expect(output).not.toContain(webhook);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const surrealBinary = process.env.SURREAL_BINARY;
test.skipIf(!surrealBinary)("公司 fork：预览零写入、提交后可读回，目标库消失不会重建", async () => {
  const fork = startMemorySurrealFork(surrealBinary!);
  try {
    await fork.ready();
    const root = await fork.connect({ namespace, database: "_system" });
    await applySystemFixtureSchema(root);
    const connection = { databaseUrl: fork.url, authentication: fork.authentication };
    const before = await runHostedPriceMap(input, { ...production(), ...connection });
    expect(before.rows.map(({ status }) => status)).toEqual(["insert", "insert", "insert"]);
    const [afterPreview] = await root.query("SELECT id FROM paddle_hosted_product_price;");
    expect(afterPreview).toEqual([]);

    const committed = await runHostedPriceMap(input, { ...production({ apply: true }), ...connection });
    expect(committed.verified).toBe(true);
    const persisted = await runHostedPriceMap(input, { ...production(), ...connection });
    expect(persisted.rows.map(({ status }) => status)).toEqual(["exists", "exists", "exists"]);

    await root.use({ namespace });
    const catalogue = paddleCatalogue();
    const dropAfterConnect: PaddleFetcher = async (url, request) => {
      await root.query("REMOVE DATABASE _system;");
      return catalogue(url, request);
    };
    await expect(runHostedPriceMap(input, { ...production({ fetcher: dropAfterConnect }), ...connection })).rejects.toThrow();
    await expect(runHostedPriceMap(input, { ...production({ apply: true }), ...connection }))
      .rejects.toThrow("系统库缺少托管价格映射表的字段");
    const [directory] = await root.query<[{ databases: Record<string, unknown> }]>("INFO FOR NS;");
    expect(Object.hasOwn(directory.databases, "_system")).toBe(false);
  } finally {
    await fork.close();
  }
});
