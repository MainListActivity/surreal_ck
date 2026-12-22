import { Surreal } from "surrealdb";
import { seedQuotaPlans } from "../src/db/quota-plan-seed";
import { applySystemFixtureSchema } from "./memory-surreal-fork";

// Only a disposable cluster started by tikv-drain-fixture.sh may own a prepared namespace.
export function requirePreparedPaddleEventFixtureName(name: string | undefined): string {
  if (!name || !/^paddle_queue_ci_[a-f0-9]{20}$/u.test(name)) throw new Error("付款队列 TiKV 夹具必须使用独占的随机命名空间");
  return name;
}

export function paddleEventFixtureRpc(http: string | undefined): string {
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/u.exec(http ?? "");
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) throw new Error("只允许连接夹具创建的本地数据库");
  return `ws://127.0.0.1:${match[1]}/rpc`;
}

// A start marker survives even when the outer fixture watchdog has to terminate the process.
export async function measurePaddleFixtureStep<T>(phase: string, action: () => Promise<T>): Promise<T> {
  const started = performance.now();
  console.info("[paddle-event-queue-fixture]", JSON.stringify({ phase, state: "start" }));
  let state = "failed";
  try {
    const result = await action();
    state = "completed";
    return result;
  } finally {
    console.info("[paddle-event-queue-fixture]", JSON.stringify({ phase, state, elapsedMs: Math.round(performance.now() - started) }));
  }
}

export async function seedPaddleEventFixture(db: Surreal, namespace: string) {
  await seedQuotaPlans({ namespace, getDbSession: async () => ({
    query: (sql, params) => db.query(sql, params).collect(),
  }) });
  for (const environment of ["sandbox", "production"]) {
    await db.query(`
      LET $team = type::record("paddle_hosted_product_price", [$environment, "pri_hosted"]);
      LET $business = type::record("paddle_hosted_product_price", [$environment, "pri_hostedbusiness"]);
      LET $annualTeam = type::record("paddle_hosted_product_price", [$environment, "pri_annual"]);
      LET $annualBusiness = type::record("paddle_hosted_product_price", [$environment, "pri_annualbusiness"]);
      CREATE $team SET price_code = "team_usd_monthly", product_revision = product_plan_revision:hosted_team_v1;
      CREATE $business SET price_code = "business_usd_monthly", product_revision = product_plan_revision:hosted_business_v1;
      CREATE $annualTeam SET price_code = "team_cny_annual_once", product_revision = product_plan_revision:hosted_team_v1;
      CREATE $annualBusiness SET price_code = "business_cny_annual_once", product_revision = product_plan_revision:hosted_business_v1;
    `, { environment }).collect();
  }
}

export async function assertPreparedPaddleEventFixture(db: Surreal) {
  const [state, prices] = await db.query<[{ indexes?: Record<string, string> }, unknown[]]>(`
    INFO FOR TABLE billing_event_state;
    SELECT VALUE id FROM paddle_hosted_product_price;
  `).collect();
  if (!state?.indexes?.billing_event_state_order_subscription || prices.length !== 8) {
    throw new Error("付款队列夹具缺少索引或价格种子，拒绝运行");
  }
}

if (import.meta.main) {
  const rpc = paddleEventFixtureRpc(process.env.SURREAL_PROVISIONING_TIKV_HTTP);
  const namespace = requirePreparedPaddleEventFixtureName(process.env.PADDLE_EVENT_QUEUE_TIKV_NAMESPACE);
  const db = new Surreal();
  try {
    await measurePaddleFixtureStep("connect", () => db.connect(rpc, {
      authentication: { username: "root", password: "root" }, reconnect: false,
    }));
    await measurePaddleFixtureStep("create-namespace", async () => {
      await db.query(`DEFINE NAMESPACE ${namespace}`).collect();
      await db.use({ namespace });
      await db.query("DEFINE DATABASE _system").collect();
      await db.use({ database: "_system" });
    });
    await measurePaddleFixtureStep("system-schema", () => applySystemFixtureSchema(db));
    await measurePaddleFixtureStep("seed", () => seedPaddleEventFixture(db, namespace));
    await measurePaddleFixtureStep("verify", () => assertPreparedPaddleEventFixture(db));
  } finally {
    await db.close();
  }
}
