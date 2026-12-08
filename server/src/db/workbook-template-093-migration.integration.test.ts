import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { Surreal } from "surrealdb";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";

async function unusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("port unavailable"));
      server.close(() => resolve(address.port));
    });
  });
}

// 生产 eaa6092 发布桥诊断出的真实阻断：老旧 workbook_template 行在 sheet_defs
// （012）与 quick_tasks（016）成为必填数组前已经存在，schema DEFAULT 不回填既有行。
// 093 只补显示名也会触发整行 coerce；必须先在同一次迁移中把这两字段补成合法数组。
test("093 迁移容忍数组字段引入前遗留的 workbook_template 行", async () => {
  const port = await unusedPort();
  const password = crypto.randomUUID();
  const binary = process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`;
  const proc = Bun.spawn([
    binary, "start", "--allow-all", "--bind", `127.0.0.1:${port}`,
    "--user", "test", "--pass", password, "memory",
  ], { stdout: "ignore", stderr: "ignore" });
  const root = new Surreal();
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try { ready = (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { /* startup */ }
      if (ready) break;
      await Bun.sleep(50);
    }
    expect(ready).toBe(true);
    await root.connect(`ws://127.0.0.1:${port}/rpc`);
    await root.signin({ username: "test", password });
    await root.query("DEFINE NAMESPACE test; USE NS test; DEFINE DATABASE legacy093; USE DB legacy093;").collect();
    await root.use({ namespace: "test", database: "legacy093" });
    // 生产旧库保持 compatibility 3；新建 memory 默认 4 会拒绝“先有行、后收紧 schema”
    // 的历史时间线，而这正是本次回归要覆盖的形态。
    await root.query("ALTER DATABASE COMPATIBILITY 3;").collect();

    const scripts = await loadTemplateScripts({ oidcJwksUrl: "http://127.0.0.1:65535/jwks" });
    for (const script of scripts.filter((item) => item.version <= 11)) {
      await root.query(script.sql).collect();
    }
    await root.query(`
      CREATE workbook_template:legacy_display CONTENT {
        key: "bankruptcy-claims",
        label: "破产债权管理",
        description: "legacy row before array migrations",
        icon: "scale",
        accent: "#3366ff",
        default_name: "破产债权登记表",
        column_defs: [],
        builtin: true,
        sort_order: 1,
        created_at: time::now(),
        updated_at: time::now()
      };
    `).collect();
    for (const script of scripts.filter((item) => item.version >= 12 && item.version < 93)) {
      await root.query(script.sql).collect();
    }

    const script093 = scripts.find((item) => item.version === 93);
    expect(script093).toBeDefined();
    await root.query(script093!.sql).collect();

    const [rows] = await root.query<[Array<Record<string, unknown>>]>(`
      SELECT key, label_en, sheet_defs, quick_tasks FROM workbook_template:legacy_display;
    `);
    expect(rows?.[0]).toMatchObject({
      key: "bankruptcy-claims",
      label_en: "Bankruptcy claims management",
      sheet_defs: [],
      quick_tasks: [],
    });
  } finally {
    await root.close().catch(() => undefined);
    proc.kill("SIGTERM");
    await proc.exited;
  }
}, 30_000);
