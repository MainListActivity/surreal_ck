import { afterEach, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DateTime, StringRecordId, Surreal } from "surrealdb";
import { SurrealQuotaLifecycleStore } from "./lifecycle-store";
import { QuotaLifecycleCoordinator, type EntitlementRefreshPort } from "./subscription-lifecycle";

const binary = process.env.SURREAL_BINARY;
const cleanup: Array<() => Promise<unknown> | unknown> = [];
const migrationsDir = new URL("../../../shared/sql/system/", import.meta.url);

afterEach(async () => {
  for (const clean of cleanup.splice(0).reverse()) await clean();
});

test.skipIf(!binary)("operator intent 异步执行前重新核验运营资格：撤销能力后不落变更并 terminal_failed", async () => {
  const port = 25000 + Math.floor(Math.random() * 10000);
  const password = crypto.randomUUID();
  const proc = Bun.spawn([binary!, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "root", "--pass", password, "memory"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  cleanup.push(() => proc.kill());
  const root = new Surreal();
  cleanup.push(() => root.close());
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* startup */ }
    await Bun.sleep(50);
  }
  await root.connect(`ws://127.0.0.1:${port}/rpc`);
  await root.signin({ username: "root", password });
  await root.query("DEFINE NAMESPACE IF NOT EXISTS main; USE NS main; DEFINE DATABASE IF NOT EXISTS _system;").collect();
  await root.use({ namespace: "main", database: "_system" });
  const names = (await readdir(migrationsDir)).filter((name) => /^\d{3}-.+\.surql$/u.test(name)).sort().slice(0, 11);
  for (const name of names) {
    await root.query(await readFile(join(migrationsDir.pathname, name), "utf8")).collect();
  }
  await root.query(`
    CREATE workspace:acme CONTENT { db_name: "ws_acme", owner_subject: "owner", slug: "acme", name: "Acme", status: "active" };
    CREATE platform_operator:ada CONTENT { subject: "operator:ada" , display_name: "Ada", status: "active" };
    CREATE platform_operator_capability:ada_reconcile CONTENT {
      operator: platform_operator:ada,
      capability: "reconcile.audit",
      status: "active",
      granted_by_subject: "fixture"
    };
  `).collect();

  const queryable = {
    query: async <T = unknown>(sql: string, params?: Record<string, unknown>): Promise<T> => await root.query(sql, params) as T,
  };
  const store = new SurrealQuotaLifecycleStore(queryable);
  const refreshCalls: unknown[] = [];
  const refresher: EntitlementRefreshPort = {
    async refreshWorkspace(input) {
      refreshCalls.push(input);
      return {};
    },
  };
  const coordinator = new QuotaLifecycleCoordinator(store, refresher, "worker-reauth", undefined, {
    clock: { now: () => DateTime.now() },
    retryMs: 1000,
  });
  const submitted = await coordinator.submitOperatorIntent({
    kind: "reconcile_now",
    actorSubject: "operator:ada",
    actorCapability: "reconcile.audit",
    requestId: "reauth-revoke-1",
    workspace: new StringRecordId("workspace:acme"),
    customerReason: "验收异步资格复核",
    operatorReason: "验收异步资格复核",
    effectiveAt: DateTime.now(),
    input: { workspace: "workspace:acme" },
    impactPreview: {},
    correlationId: "reauth-correlation",
  });
  expect(submitted.kind).toBe("accepted");

  // 授权已入 intent 后、异步 worker 执行前撤销能力：执行器必须按当前控制面拒绝。
  await root.query(`UPDATE platform_operator_capability:ada_reconcile SET status = "revoked";`).collect();
  expect(await coordinator.processNextOperatorIntent()).toBe("failed");
  expect(refreshCalls).toHaveLength(0);

  const [states] = await root.query<[Array<Record<string, unknown>>]>(
    "SELECT state, last_error_code, processed_at FROM quota_operator_intent_state;",
  );
  expect(states).toEqual([
    expect.objectContaining({
      state: "terminal_failed",
      last_error_code: "operator_capability_mismatch",
      processed_at: expect.anything(),
    }),
  ]);
}, 30_000);
