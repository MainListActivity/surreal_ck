import { afterEach, describe, expect, test } from "bun:test";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { Surreal } from "surrealdb";
import { homedir } from "node:os";

/**
 * 工作区模板迁移的非空库回归（真实 SurrealDB）：
 * 生产激活曾在 employee_trigger 已有数千行时，因新增非空 int 字段被拒
 * （SCHEMAFULL + 兼容性级别 4：有行的表不接受非空新类型字段）。
 * 模拟迁移真实路径：先应用除最高版本外的全部脚本（既有库形态），
 * 写入业务行，再应用最高版本脚本（迁移面）——后加的非空字段在这里暴露。
 * 每个脚本只在引入当口是「最高版本」，因此该形态天然覆盖未来新增脚本。
 */

const opened: Surreal[] = [];
let proc: ReturnType<typeof Bun.spawn> | undefined;

afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((db) => db.close()));
  proc?.kill();
  proc = undefined;
});

async function setupFixture(database: string) {
  const port = 23000 + Math.floor(Math.random() * 10000);
  const password = crypto.randomUUID();
  const binary = process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`;
  proc = Bun.spawn(
    [binary, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "test", "--pass", password, "memory"],
    { stdout: "ignore", stderr: "ignore" },
  );
  const namespace = "main";
  const root = new Surreal();
  opened.push(root);
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* startup */ }
      await Bun.sleep(50);
    }
    const url = `ws://127.0.0.1:${port}/rpc`;
    await root.connect(url);
    await root.signin({ username: "test", password });
    await root.query(
      `DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS ${database}; USE DB ${database};`,
    ).collect();
    await root.use({ namespace, database });
    return { root };
  } catch (cause) {
    proc.kill();
    throw cause;
  }
}

describe("工作区模板非空库迁移（真实 SurrealDB）", () => {
  test("最高版本脚本在已有业务行的库上应用成功且数据行保留", async () => {
    const { root } = await setupFixture(`tplmig${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`);
    const scripts = await loadTemplateScripts({ oidcJwksUrl: "http://127.0.0.1:1/jwks" });
    const maxVersion = Math.max(...scripts.map((s) => s.version));
    const prior = scripts.filter((s) => s.version < maxVersion);
    const latest = scripts.filter((s) => s.version === maxVersion);
    expect(latest.length).toBeGreaterThan(0);

    for (const script of prior) {
      await root.query(script.sql).collect();
    }

    await root.query(
      `CREATE employee_trigger:mig1 CONTENT {
         employee: user:fixture, reason: "qa-migration", status: "completed",
         idempotency_key: "migration-seed", attempts: 1
       };`,
    ).collect();

    for (const script of latest) {
      await root.query(script.sql).collect();
    }

    const [rows] = await root.query<[Array<Record<string, unknown>>]>(
      `SELECT id, status, attempts FROM employee_trigger WHERE id = employee_trigger:mig1;`,
    ).collect();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("completed");
    expect(rows[0]?.attempts).toBe(1);
  });
});
