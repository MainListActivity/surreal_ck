// 临时探针：真实模板 + manual 路径全链路计时（不提交）。
import { afterAll, beforeAll, describe, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { Surreal } from "surrealdb";
import { closeRootConnection } from "../db/root-connection";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { env } from "../env";
import { createWorkspaceCreator, type CreateWorkspaceSessionFactory } from "./create-workspace";

const namespace = "main";
const endpoint = (process.env.SURREAL_PROVISIONING_TIKV_HTTP ?? "http://127.0.0.1:18311").replace(/^http/, "ws");
const sessions = new Map<string, Surreal>();
const migrationsUrl = new URL("../../../shared/sql/system/", import.meta.url);

const getDbSession: CreateWorkspaceSessionFactory = async (database) => {
  const existing = sessions.get(database);
  if (existing) return existing;
  const db = new Surreal();
  await db.connect(`${endpoint}/rpc`, { authentication: { username: "root", password: "root" }, namespace, database });
  sessions.set(database, db);
  return db;
};

// 计时包装：给会话包一层统计 query 次数与耗时
function timed(db: Surreal, label: string, stats: Map<string, { n: number; ms: number }>) {
  return { async query(sql: string, vars?: unknown) {
    const key = /BEGIN TRANSACTION/.test(sql) ? "tx" : "bare";
    const s = stats.get(key) ?? { n: 0, ms: 0 };
    stats.set(key, s);
    const t = performance.now();
    try { return await db.query(sql as never, vars as never); }
    finally { s.n += 1; s.ms += performance.now() - t; }
  } };
}

beforeAll(async () => {
  const bootstrap = new Surreal();
  await bootstrap.connect(`${endpoint}/rpc`, { authentication: { username: "root", password: "root" } });
  await bootstrap.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`).collect().catch(() => undefined);
  await bootstrap.use({ namespace });
  await bootstrap.query("REMOVE DATABASE IF EXISTS _system; DEFINE DATABASE _system;").collect();
  const systemDb = await getDbSession("_system");
  const migrations = (await readdir(migrationsUrl)).filter((e) => /^\d{3}-.+\.surql$/u.test(e)).sort();
  for (const migration of migrations) await systemDb.query(await readFile(new URL(migration, migrationsUrl), "utf8"));
  await seedQuotaPlans({ getDbSession, namespace });
  await bootstrap.close();
}, 120_000);

afterAll(async () => {
  await Promise.all([...sessions.values()].map(async (db) => await db.close()));
  sessions.clear();
  await closeRootConnection();
});

describe("provision timing probe", () => {
  test("manual path with real templates", async () => {
    const creator = createWorkspaceCreator({ getDbSession, namespace });
    const t0 = performance.now();
    const result = await creator.createWorkspace({
      operationId: "probe:timing", subject: "probe-owner", email: "probe@example.invalid",
      name: "probe-timing", slug: "probe-timing",
      resourceSource: { planKey: "pro", sourceKind: "manual" as const },
    });
    console.log("PROBE-RESULT:", result.kind, "totalMs:", Math.round(performance.now() - t0));
    if (result.kind !== "created") console.log("PROBE-DETAIL:", JSON.stringify(result).slice(0, 300));
  }, 300_000);
});
