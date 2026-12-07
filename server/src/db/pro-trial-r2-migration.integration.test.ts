import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { readFile, readdir } from "node:fs/promises";
import { jsonify, Surreal } from "surrealdb";
import { TRIAL_V3_LIMITS } from "@surreal-ck/shared/native-quota";
import { seedQuotaPlans } from "./quota-plan-seed";
import { SurrealTrialStore } from "../workspaces/pro-trial-store";

const binary = process.env.SURREAL_BINARY;
const localTest = test.skipIf(!binary);

const migrationsDir = new URL("../../../shared/sql/system/", import.meta.url);
let child: ReturnType<typeof Bun.spawn> | undefined;
let rpcUrl = "";

async function allocatePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("port allocation failed"));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

async function openDatabase(database: string): Promise<Surreal> {
  const db = new Surreal();
  await db.connect(rpcUrl, {
    authentication: { username: "root", password: "local-test" },
  });
  await db.query(`DEFINE NAMESPACE IF NOT EXISTS main; USE NS main; DEFINE DATABASE IF NOT EXISTS ${database};`);
  await db.use({ namespace: "main", database });
  return db;
}

async function loadSystemMigrations(): Promise<Array<{ version: number; name: string; sql: string }>> {
  const files = (await readdir(migrationsDir))
    .filter((file) => /^\d{3}-.+\.surql$/u.test(file))
    .sort();
  return Promise.all(
    files.map(async (name) => ({
      version: Number(name.slice(0, 3)),
      name,
      sql: await readFile(new URL(name, migrationsDir), "utf8"),
    })),
  );
}

beforeAll(async () => {
  if (!binary) return;
  const port = await allocatePort();
  const endpoint = `http://127.0.0.1:${port}`;
  rpcUrl = `ws://127.0.0.1:${port}/rpc`;
  child = Bun.spawn(
    [binary, "start", "--no-banner", "--log", "none", "--bind", `127.0.0.1:${port}`, "--user", "root", "--pass", "local-test", "memory"],
    { stdout: "ignore", stderr: "ignore" },
  );
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      if ((await fetch(`${endpoint}/health`)).ok) return;
    } catch {
      /* startup */
    }
    await Bun.sleep(100);
  }
  throw new Error("local SurrealDB failed to start");
});

afterAll(async () => {
  child?.kill();
  if (child) await child.exited;
});

describe("068-pro-trial-r2 system migration (D37)", () => {
  localTest("全新/本地部署无 hg7zr9pzw9he03forv09 时只建 product_plan:pro_trial、不切配置且幂等", async () => {
    const db = await openDatabase("sys_d37_fresh");
    try {
      const migrations = await loadSystemMigrations();
      for (const migration of migrations) {
        await db.query(migration.sql);
      }
      // 重复执行 068 幂等
      const m068 = migrations.find((m) => m.version === 68)!;
      await db.query(m068.sql);

      const [plan, productRev, trialRev, config] = jsonify(
        await db.query(
          `SELECT * FROM ONLY product_plan:pro_trial;
           SELECT * FROM ONLY product_plan_revision:pro_trial_v1;
           SELECT * FROM ONLY pro_trial_revision:pro_trial_r2;
           SELECT * FROM ONLY pro_trial_configuration:current;`,
        ),
      ) as [Record<string, unknown> | null, unknown, unknown, unknown];

      expect(plan).toMatchObject({
        id: "product_plan:pro_trial",
        plan_key: "pro_trial",
        display_name: "Pro Trial",
        status: "active",
      });
      expect(plan?.active_revision ?? null).toBeNull();
      expect(productRev ?? null).toBeNull();
      expect(trialRev ?? null).toBeNull();
      expect(config ?? null).toBeNull();
    } finally {
      await db.close();
    }
  }, 60_000);

  localTest("存在生产 QA fixture 时创建 pro_trial_v1/pro_trial_r2、切换 current 保留 enabled、不迁移既有试用且可被 SurrealTrialStore 读取", async () => {
    const db = await openDatabase("sys_d37_prod_fixture");
    try {
      const migrations = await loadSystemMigrations();
      for (const migration of migrations.filter((m) => m.version < 68)) {
        await db.query(migration.sql);
      }
      await seedQuotaPlans({ getDbSession: async () => db, namespace: "main" });

      // 模拟生产现状：lca10_qa_r1 + product_plan_revision:hg7zr9pzw9he03forv09 (trial_v1) + current(enabled=true) + 既有试用
      await db.query(`
        CREATE content_collection:qa_law CONTENT {
          collection_key: "qa_law",
          display_name: "法规合集",
          status: "active"
        };
        CREATE content_template_revision:qa_content_v1 CONTENT {
          collections: [{ collection: content_collection:qa_law, collection_key: "qa_law", display_name: "法规合集" }],
          actions: ["browse", "search", "read", "cite"],
          created_by_subject: "ops:seed"
        };
        CREATE ai_template_revision:qa_ai_v1 CONTENT {
          actions: ["research", "generate"],
          created_by_subject: "ops:seed"
        };
        CREATE feature_template_revision:qa_feature_v1 CONTENT {
          features: [{ feature_key: "ai_cycle_allowance", enabled: true, limit_value: 200 }],
          created_by_subject: "ops:seed"
        };
        CREATE product_plan:qa_pro_trial SET plan_key = "qa_pro_trial", display_name = "QA Pro Trial", status = "active";
        CREATE product_plan_revision:hg7zr9pzw9he03forv09 CONTENT {
          plan: product_plan:qa_pro_trial,
          revision: 1,
          resource_template: quota_plan_revision:trial_v1,
          content_template: content_template_revision:qa_content_v1,
          ai_template: ai_template_revision:qa_ai_v1,
          feature_template: feature_template_revision:qa_feature_v1,
          created_by_subject: "ops:seed",
          correlation_id: "qa:seed"
        };
        CREATE pro_trial_revision:lca10_qa_r1 CONTENT {
          product_revision: product_plan_revision:hg7zr9pzw9he03forv09,
          research_rate: 4,
          rate_revision: 3,
          duration_days: 7,
          reminder_hours: [48, 24],
          fixture: true,
          approved_by: "ops:qa",
          approval_reason: "QA fixture"
        };
        CREATE pro_trial_configuration:current CONTENT {
          revision: pro_trial_revision:lca10_qa_r1,
          enabled: true,
          updated_by: "ops:qa"
        };
        CREATE billing_account:existing CONTENT { account_key: "existing", name: "Existing", kind: "personal", status: "active" };
        CREATE billing_account_member CONTENT { billing_account: billing_account:existing, subject: "owner", role: "owner", status: "active" };
        CREATE pro_trial_eligibility CONTENT { billing_account: billing_account:existing, enabled: true, reason: "test", approved_by: "ops" };
        LET $now = time::now();
        CREATE pro_trial_claim:already_started CONTENT {
          billing_account: billing_account:existing,
          subject: "owner",
          name: "Old Trial",
          slug: "old-trial",
          request_key: "req-1",
          started_at: $now,
          ends_at: $now + 7d,
          offer: { revision: "pro_trial_revision:lca10_qa_r1", resourceRevision: "quota_plan_revision:trial_v1" },
          state: "active"
        };
      `);

      const m068 = migrations.find((m) => m.version === 68)!;
      await db.query(m068.sql);
      // 幂等重跑
      await db.query(m068.sql);

      const [plan, productRev, trialRev, config, existingClaim] = jsonify(
        await db.query(
          `SELECT * FROM ONLY product_plan:pro_trial;
           SELECT * FROM ONLY product_plan_revision:pro_trial_v1;
           SELECT * FROM ONLY pro_trial_revision:pro_trial_r2;
           SELECT * FROM ONLY pro_trial_configuration:current;
           SELECT * FROM ONLY pro_trial_claim:already_started;`,
        ),
      ) as [
        Record<string, unknown>,
        Record<string, unknown>,
        Record<string, unknown>,
        Record<string, unknown>,
        Record<string, unknown>,
      ];

      expect(plan).toMatchObject({
        id: "product_plan:pro_trial",
        plan_key: "pro_trial",
        status: "active",
        active_revision: "product_plan_revision:pro_trial_v1",
      });
      expect(productRev).toMatchObject({
        id: "product_plan_revision:pro_trial_v1",
        plan: "product_plan:pro_trial",
        revision: 1,
        resource_template: "quota_plan_revision:trial_v3",
        content_template: "content_template_revision:qa_content_v1",
        ai_template: "ai_template_revision:qa_ai_v1",
        feature_template: "feature_template_revision:qa_feature_v1",
      });
      expect(trialRev).toMatchObject({
        id: "pro_trial_revision:pro_trial_r2",
        product_revision: "product_plan_revision:pro_trial_v1",
        research_rate: 4,
        rate_revision: 3,
        duration_days: 7,
        reminder_hours: [48, 24],
        fixture: false,
        approved_by: "产品负责人(Claude) D37",
      });
      expect(config).toMatchObject({
        id: "pro_trial_configuration:current",
        revision: "pro_trial_revision:pro_trial_r2",
        enabled: true,
        updated_by: "system:migration:068",
      });
      // 已开通试用不迁移
      expect(existingClaim.offer).toEqual({
        revision: "pro_trial_revision:lca10_qa_r1",
        resourceRevision: "quota_plan_revision:trial_v1",
      });

      // SurrealTrialStore.offer() 正常读取新修订与 trial_v3 容量
      const trialStore = new SurrealTrialStore(async () => db);
      const offer = await trialStore.offer("owner", "existing");
      expect(offer).toMatchObject({
        revision: "pro_trial_revision:pro_trial_r2",
        productRevision: "product_plan_revision:pro_trial_v1",
        resourceRevision: "quota_plan_revision:trial_v3",
        researchRate: 4,
        rateRevision: 3,
        reminderHours: [48, 24],
        fixture: false,
      });
      expect(offer.capacity.map((entry) => entry.limit)).toEqual([
        TRIAL_V3_LIMITS.tables,
        TRIAL_V3_LIMITS.fields,
        TRIAL_V3_LIMITS.records,
      ]);

      // 验证 enabled=false 时也保持原值不被改成 true
      await db.query("UPDATE pro_trial_configuration:current SET enabled = false;");
      await db.query(m068.sql);
      const [configAfter] = jsonify(
        await db.query("SELECT enabled, revision FROM ONLY pro_trial_configuration:current;"),
      ) as [Record<string, unknown>];
      expect(configAfter).toEqual({
        enabled: false,
        revision: "pro_trial_revision:pro_trial_r2",
      });
    } finally {
      await db.close();
    }
  }, 60_000);
});
