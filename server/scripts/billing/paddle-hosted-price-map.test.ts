import { expect, test } from "bun:test";
import { RecordId } from "surrealdb";
import { parseHostedPriceMap, syncHostedPriceMap } from "./paddle-hosted-price-map";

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
      return {
        ...session(() => pending),
        async commit() { transactions.push("commit"); stored = pending; },
        async cancel() { transactions.push("cancel"); },
      };
    },
  };
}

test("托管目录的六个价格键按前缀映射到 Team 和 Business 修订", () => {
  const prices = parseHostedPriceMap(JSON.stringify({
    team_usd_annual: "pri_ta",
    team_usd_monthly: "pri_tm",
    team_cny_annual_once: "pri_tc",
    business_usd_annual: "pri_ba",
    business_usd_monthly: "pri_bm",
    business_cny_annual_once: "pri_bc",
  }));
  expect(prices).toEqual([
    { planCode: "team_usd_annual", priceId: "pri_ta", revision: "hosted_team_v1" },
    { planCode: "team_usd_monthly", priceId: "pri_tm", revision: "hosted_team_v1" },
    { planCode: "team_cny_annual_once", priceId: "pri_tc", revision: "hosted_team_v1" },
    { planCode: "business_usd_annual", priceId: "pri_ba", revision: "hosted_business_v1" },
    { planCode: "business_usd_monthly", priceId: "pri_bm", revision: "hosted_business_v1" },
    { planCode: "business_cny_annual_once", priceId: "pri_bc", revision: "hosted_business_v1" },
  ]);
});

test("拒绝目录之外的套餐键、无效价格 ID 和输入内重复使用的价格 ID", () => {
  expect(() => parseHostedPriceMap('{"team_usd_weekly":"pri_fixture"}')).toThrow("未知的托管价格键");
  expect(() => parseHostedPriceMap('{"pc_license_usd":"pri_fixture"}')).toThrow("未知的托管价格键");
  expect(() => parseHostedPriceMap('{"team_usd_annual":"pro_fixture"}')).toThrow("价格 ID 格式无效");
  expect(() => parseHostedPriceMap('{"team_usd_annual":"pri_same","business_usd_annual":"pri_same"}')).toThrow("已用于另一条输入映射");
});

const input = parseHostedPriceMap('{"team_usd_annual":"pri_add","team_usd_monthly":"pri_same","business_usd_annual":"pri_conflict"}');
const seed = [
  { id: price("sandbox", "pri_add"), price_code: "business_usd_monthly", product_revision: revision("hosted_business_v1") },
  { id: price("production", "pri_same"), price_code: "team_usd_monthly", product_revision: revision("hosted_team_v1") },
  { id: price("production", "pri_conflict"), price_code: "team_usd_annual", product_revision: revision("hosted_team_v1") },
];

test("默认 dry-run 只读目标环境，报告新增、已存在和冲突", async () => {
  const db = database(seed);
  const receipt = await syncHostedPriceMap(db, "production", input);
  expect(receipt).toMatchObject({
    environment: "production", mode: "dry-run", verified: false,
    rows: [
      { planCode: "team_usd_annual", priceId: "pri_add", productRevision: "product_plan_revision:hosted_team_v1", status: "insert" },
      { planCode: "team_usd_monthly", priceId: "pri_same", status: "exists" },
      { planCode: "business_usd_annual", priceId: "pri_conflict", status: "conflict", previous: {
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
  const receipt = await syncHostedPriceMap(db, "production", input, true);
  expect(receipt).toMatchObject({ mode: "apply", verified: true });
  expect(db.queries.filter((query) => query === "UPSERT")).toHaveLength(2);
  expect(db.transactions).toEqual(["begin", "commit"]);
  expect(db.rows()).toContainEqual(seed[0]);
  expect(db.rows()).toContainEqual({
    id: price("production", "pri_conflict"), price_code: "business_usd_annual", product_revision: revision("hosted_business_v1"),
  });
  const rerun = await syncHostedPriceMap(db, "production", input, true);
  expect(rerun.rows.map(({ status }) => status)).toEqual(["exists", "exists", "exists"]);
  expect(db.queries.filter((query) => query === "UPSERT")).toHaveLength(2);
});

test("回读校验失败取消整批写入", async () => {
  const db = database(seed, { dropPlan: "business_usd_annual" });
  await expect(syncHostedPriceMap(db, "production", input, true)).rejects.toThrow("回读结果与计划不一致");
  expect(db.transactions).toEqual(["begin", "cancel"]);
  expect(db.rows()).toEqual(seed);
});

test("冲突回执只显示可识别的套餐编码与修订", async () => {
  const db = database([{
    id: price("production", "pri_add"), price_code: "fixture-invalid-field", product_revision: revision("fixture-invalid-field"),
  }]);
  const receipt = await syncHostedPriceMap(db, "production", input);
  expect(receipt.rows[0]).toMatchObject({ status: "conflict", previous: { planCode: null, productRevision: null } });
  expect(JSON.stringify(receipt)).not.toContain("fixture-invalid-field");
});
