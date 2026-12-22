import { readFile } from "node:fs/promises";
import { RecordId, Surreal } from "surrealdb";
import { SELECT_OPEN_LEGACY_PADDLE_CHECKOUT_CLAIM } from "../src/billing/paddle-checkout";
import { applyPaddleCheckoutMigration, PADDLE_CHECKOUT_MIGRATION_NAME } from "../src/db/paddle-checkout-migration";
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
      CREATE ONLY type::record("paddle_hosted_product_price", [$environment, "pri_0123456789abcdefghijklmnop"])
        SET price_code = "team_usd_annual", product_revision = product_plan_revision:hosted_team_v1;
    `, { environment }).collect();
  }
}

// The .5 TiKV fork rejected the redundant index with old claims present, not on an empty database.
// Only this isolated namespace ever receives these synthetic old-format rows.
const migrationSubscriptionKeys = Array.from({ length: 17 }, (_, index) => `migration_102_existing_${index}`);
const migrationClaimKeys = migrationSubscriptionKeys.slice(0, 6);
async function seedExistingPaddleMigrationFixture(db: Surreal) {
  await db.query(`
    FOR $key IN $subscriptionKeys {
      LET $workspace = type::record("workspace", $key);
      LET $account = type::record("billing_account", $key);
      CREATE ONLY $workspace SET db_name = "ws_" + $key, slug = $key, name = $key, owner_subject = $key, status = "active";
      CREATE ONLY $account SET account_key = $key, name = $key, kind = "team", status = "active";
      CREATE ONLY type::record("billing_subscription", ["sandbox", $key]) SET
        environment = "sandbox", subscription_id = $key, status = "active", occurred_at = time::now(),
        quota_state = "claimed", quota_claim = { workspace: $workspace, billing_account: $account,
          customer_id: "fixture", claimed_by_subject: $key, claimed_at: time::now() };
    };
    FOR $key IN $claimKeys {
      CREATE ONLY type::record("paddle_checkout_claim", $key) SET workspace = type::record("workspace", $key),
        billing_account = type::record("billing_account", $key), subject = $key,
        customer_id = "fixture", environment = "sandbox", issued_at = time::now() - 2h, expires_at = time::now() - 1h;
    };
  `, { subscriptionKeys: migrationSubscriptionKeys, claimKeys: migrationClaimKeys }).collect();
}

async function migrationFixtureState(db: Surreal) {
  const [subscriptions, claims] = await db.query<[unknown[], unknown[]]>(`
    SELECT * FROM billing_subscription WHERE subscription_id IN $subscriptionKeys ORDER BY subscription_id;
    SELECT * FROM paddle_checkout_claim WHERE record::id(id) IN $claimKeys ORDER BY id;
  `, { subscriptionKeys: migrationSubscriptionKeys, claimKeys: migrationClaimKeys }).collect();
  if (subscriptions.length !== migrationSubscriptionKeys.length || claims.length !== migrationClaimKeys.length) {
    throw new Error("missing existing billing rows in the isolated 102 migration check");
  }
  return JSON.stringify([subscriptions, claims]);
}

async function assertLegacyClaimUsesWorkspaceIndex(db: Surreal) {
  const expected = migrationClaimKeys[0]!;
  const variables = { workspace: new RecordId("workspace", expected), environment: "sandbox" };
  type PlanNode = {
    operator?: string;
    attributes?: Record<string, unknown>;
    children?: PlanNode[];
    metrics?: { output_rows?: number };
  };
  const [claim, explain] = await db.query<[RecordId | undefined, PlanNode]>(`
    ${SELECT_OPEN_LEGACY_PADDLE_CHECKOUT_CLAIM};
    ${SELECT_OPEN_LEGACY_PADDLE_CHECKOUT_CLAIM} EXPLAIN FULL;
  `, variables).collect();
  const descendants = (node: PlanNode): PlanNode[] => [node, ...(node.children ?? []).flatMap(descendants)];
  const nodes = descendants(explain);
  const index = nodes.find(({ operator, attributes }) => operator === "IndexScan"
    && attributes?.table === "paddle_checkout_claim" && attributes.index === "paddle_checkout_claim_workspace"
    && attributes.access === `= ${String(variables.workspace)}`);
  if (String(claim) !== String(new RecordId("paddle_checkout_claim", expected))
    || !index || nodes.some(node => node.operator === "TableScan")) {
    throw new Error("old-checkout lookup did not use an equality scan of its workspace index: " + JSON.stringify(explain));
  }
  console.info("[paddle-event-queue-fixture] legacy lookup plan", {
    operator: index.operator, index: index.attributes?.index, access: index.attributes?.access,
    outputRows: index.metrics?.output_rows, tableScans: 0,
  });
}

async function clearPaddleMigrationFixture(db: Surreal) {
  await db.query(`
    FOR $key IN $claimKeys { DELETE ONLY type::record("paddle_checkout_claim", $key); };
    FOR $key IN $subscriptionKeys {
      DELETE ONLY type::record("billing_subscription", ["sandbox", $key]);
      DELETE ONLY type::record("workspace", $key);
      DELETE ONLY type::record("billing_account", $key);
    };
  `, { subscriptionKeys: migrationSubscriptionKeys, claimKeys: migrationClaimKeys }).collect();
}

export async function assertPreparedPaddleEventFixture(db: Surreal) {
  const [events, slots, catalog] = await db.query<[
    { indexes?: Record<string, string> }, { indexes?: Record<string, string> }, unknown[],
  ]>(`
    INFO FOR TABLE billing_event_state;
    INFO FOR TABLE paddle_checkout_slot;
    SELECT VALUE id FROM paddle_hosted_product_price;
  `).collect();
  if (!events?.indexes?.billing_event_state_order_subscription || !slots?.indexes?.paddle_checkout_slot_workspace
    || catalog?.length !== 10) throw new Error("付款队列 TiKV 夹具的迁移或目录未准备完成");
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
      await db.query(`DEFINE NAMESPACE ${namespace};`).collect();
      await db.use({ namespace });
      await db.query("DEFINE DATABASE _system;").collect();
      await db.use({ database: "_system" });
    });
    await measurePaddleFixtureStep("schema-001-through-101", () => applySystemFixtureSchema(db, { throughVersion: 101 }));
    const existingRows = await measurePaddleFixtureStep("seed-existing-17-subscriptions-6-claims", async () => {
      await seedExistingPaddleMigrationFixture(db);
      return migrationFixtureState(db);
    });
    await measurePaddleFixtureStep("migration-102-existing", async () => {
      const sql = await readFile(new URL(`../../shared/sql/system/${PADDLE_CHECKOUT_MIGRATION_NAME}`, import.meta.url), "utf8");
      await applyPaddleCheckoutMigration({ query: (sql, params) => db.query(sql, params).collect() }, sql);
    });
    await measurePaddleFixtureStep("verify-and-remove-synthetic-existing-rows", async () => {
      if (await migrationFixtureState(db) !== existingRows) throw new Error("migration 102 changed the old billing rows");
      await assertLegacyClaimUsesWorkspaceIndex(db);
      await clearPaddleMigrationFixture(db);
    });
    await measurePaddleFixtureStep("schema-after-102", () => applySystemFixtureSchema(db, { fromVersion: 103 }));
    await measurePaddleFixtureStep("seed", () => seedPaddleEventFixture(db, namespace));
    await measurePaddleFixtureStep("verify", () => assertPreparedPaddleEventFixture(db));
  } finally {
    await db.close();
  }
}
