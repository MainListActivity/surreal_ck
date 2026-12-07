import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { Surreal } from "surrealdb";
import { SurrealCspReportAggregateStore } from "./csp-report-store";

const surrealBinary = process.env.SURREAL_BINARY ?? `${homedir()}/.cache/sck-surreal/surreal`;
const NAMESPACE = "csp_report_test";

async function waitReady(port: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return;
    } catch {
      // 实例尚未监听。
    }
    await Bun.sleep(50);
  }
  throw new Error("surreal fork did not become ready");
}

describe("csp_report_aggregate — 公司 fork 真机聚合", () => {
  test("唯一键幂等计数、过期清理、容量上限与只读汇总", async () => {
    const port = 30000 + Math.floor(Math.random() * 10_000);
    const password = crypto.randomUUID();
    const proc = Bun.spawn([
      surrealBinary,
      "start",
      "--allow-all",
      "--bind", `127.0.0.1:${port}`,
      "--user", "test",
      "--pass", password,
      "memory",
    ], { stdout: "ignore", stderr: "ignore" });
    const db = new Surreal();
    try {
      await waitReady(port);
      await db.connect(`ws://127.0.0.1:${port}/rpc`);
      await db.signin({ username: "test", password });
      await db.query(`DEFINE NAMESPACE IF NOT EXISTS ${NAMESPACE}; USE NS ${NAMESPACE}; DEFINE DATABASE IF NOT EXISTS _system;`).collect();
      await db.use({ namespace: NAMESPACE, database: "_system" });
      await db.query(await Bun.file(new URL(
        "../../../shared/sql/system/074-csp-report-aggregate.surql",
        import.meta.url,
      )).text()).collect();

      const store = new SurrealCspReportAggregateStore(async (database, namespace) => {
        await db.use({ namespace, database });
        return { query: (sql: string, params?: Record<string, unknown>) => db.query(sql, params).collect() };
      }, NAMESPACE, 2);
      const inline = { sourceHost: "l.maplayer.top", directive: "script-src-elem", blockedUri: "inline" } as const;
      const external = { sourceHost: "l.maplayer.top", directive: "script-src-elem", blockedUri: "https://cdn.example.net" } as const;
      const image = { sourceHost: "l.maplayer.top", directive: "img-src", blockedUri: "https://img.example.net" } as const;

      expect(await store.increment(inline)).toBe("stored");
      expect(await store.increment(inline)).toBe("stored");
      expect(await store.increment(external)).toBe("stored");
      let rows = await store.list(10);
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.blockedUri === "inline")).toMatchObject({
        host: "l.maplayer.top",
        directive: "script-src-elem",
        count: 2,
      });
      expect(rows.find((row) => row.blockedUri === "https://cdn.example.net")).toMatchObject({ count: 1 });
      expect(rows[0]?.firstSeenAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);

      // 容量上限只阻止新聚合键；既有键仍可继续计数，避免攻击者塞满基数后丢光既有信号。
      expect(await store.increment(image)).toBe("at-cap");
      expect(await store.increment(inline)).toBe("stored");
      rows = await store.list(10);
      expect(rows).toHaveLength(2);
      expect(rows.some((row) => row.directive === "img-src")).toBe(false);
      expect(rows.find((row) => row.blockedUri === "inline")?.count).toBe(3);

      // 并发新键经单 origin 串行化后也不能越过容量上限。
      await db.query(`DELETE csp_report_aggregate;`).collect();
      const concurrent = await Promise.all(Array.from({ length: 8 }, (_, index) => store.increment({
        sourceHost: "l.maplayer.top",
        directive: `script-src-${index}`,
        blockedUri: "inline",
      })));
      expect(concurrent.filter((result) => result === "stored")).toHaveLength(2);
      expect(concurrent.filter((result) => result === "at-cap")).toHaveLength(6);
      expect(await store.list(10)).toHaveLength(2);

      await db.query(`INSERT INTO csp_report_aggregate {
        host: "l.maplayer.top", directive: "style-src", blocked_uri: "inline", count: 1,
        first_seen_at: d"2020-01-01T00:00:00Z", last_seen_at: d"2020-01-01T00:00:00Z", expires_at: d"2020-01-02T00:00:00Z"
      };`).collect();
      rows = await store.list(10);
      expect(rows).toHaveLength(2);
      expect(rows.some((row) => row.directive === "style-src")).toBe(false);
    } finally {
      await db.close().catch(() => undefined);
      proc.kill();
      await proc.exited;
    }
  }, 60_000);
});
