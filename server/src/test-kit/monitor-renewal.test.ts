import { describe, expect, test } from "bun:test";
import { runMonitorSubjectRenewal } from "./monitor-renewal";
import type { OpsAlert } from "../ops-alert/ops-alert";
import type { Queryable } from "../test-subjects/store";

function fakeDb(rules: { sql: string; rows?: Record<string, unknown>[] }[]) {
  const queries: string[] = [];
  const db: Queryable = {
    async query(sql: string, _params: Record<string, unknown> = {}) {
      queries.push(sql.replace(/\s+/g, " ").slice(0, 60));
      for (const rule of rules) {
        if (sql.includes(rule.sql)) return [rule.rows ?? []];
      }
      return [[]];
    },
  };
  return { db, queries };
}

const NOW = new Date("2026-12-11T00:00:00Z");

describe("runMonitorSubjectRenewal", () => {
  test("距到期超过 15 天：不续（零事务）", async () => {
    const { db, queries } = fakeDb([
      { sql: "SELECT subject, expires_at FROM test_subject", rows: [{ subject: "s1", expires_at: "2026-12-30T00:00:00Z" }] },
    ]);
    const out = await runMonitorSubjectRenewal({ systemDb: db, subjects: ["s1"], now: () => NOW });
    expect(out).toMatchObject({ renewed: 0, skipped: 1, failed: 0 });
    expect(queries.some((q) => q.includes("BEGIN TRANSACTION"))).toBe(false);
  });

  test("距到期不足 15 天：发续期事务", async () => {
    const { db, queries } = fakeDb([
      { sql: "SELECT subject, expires_at FROM test_subject", rows: [{ subject: "s1", expires_at: "2026-12-20T00:00:00Z" }] },
    ]);
    const out = await runMonitorSubjectRenewal({ systemDb: db, subjects: ["s1"], now: () => NOW });
    expect(out).toMatchObject({ renewed: 1 });
    expect(queries.some((q) => q.includes("BEGIN TRANSACTION"))).toBe(true);
  });

  test("主体行不存在（已被回收）：critical 告警", async () => {
    const alerts: OpsAlert[] = [];
    const { db } = fakeDb([]);
    const out = await runMonitorSubjectRenewal({
      systemDb: db, subjects: ["ghost"], now: () => NOW,
      alert: async (a) => { alerts.push(a); },
    });
    expect(out.failed).toBe(1);
    expect(alerts[0]).toMatchObject({ severity: "critical", key: "test-kit-monitor-renewal:ghost" });
  });

  test("续期事务抛错：critical 告警且不中断后续主体", async () => {
    const alerts: OpsAlert[] = [];
    const db: Queryable = {
      async query(sql: string) {
        if (sql.includes("SELECT subject, expires_at")) {
          return [[{ subject: "s1", expires_at: "2026-12-20T00:00:00Z" }]];
        }
        if (sql.includes("BEGIN TRANSACTION")) throw new Error("db 连接断开");
        return [[]];
      },
    };
    const out = await runMonitorSubjectRenewal({
      systemDb: db, subjects: ["s1"], now: () => NOW,
      alert: async (a) => { alerts.push(a); },
    });
    expect(out.failed).toBe(1);
    expect(alerts[0]?.title).toContain("续期失败");
  });

  test("受保护邮箱解析登记主体后按同一阈值续期", async () => {
    const { db, queries } = fakeDb([
      { sql: "string::lowercase(email) = $email", rows: [{ subject: "s-protected" }] },
      { sql: "SELECT subject, expires_at FROM test_subject WHERE subject", rows: [{ subject: "s-protected", expires_at: "2026-12-20T00:00:00Z" }] },
    ]);
    const out = await runMonitorSubjectRenewal({
      systemDb: db,
      subjects: [],
      protectedEmails: ["QA-Synth@Example.com"],
      now: () => NOW,
    });
    expect(out).toMatchObject({ renewed: 1, skipped: 0, failed: 0 });
    expect(queries.some((q) => q.includes("BEGIN TRANSACTION"))).toBe(true);
  });

  test("受保护邮箱没有唯一登记主体：critical 告警且不续期", async () => {
    const alerts: OpsAlert[] = [];
    const { db, queries } = fakeDb([]);
    const out = await runMonitorSubjectRenewal({
      systemDb: db,
      subjects: [],
      protectedEmails: ["missing@example.com"],
      now: () => NOW,
      alert: async (a) => { alerts.push(a); },
    });
    expect(out).toMatchObject({ renewed: 0, skipped: 0, failed: 1 });
    expect(alerts[0]).toMatchObject({ severity: "critical", title: "受保护合成监控夹具未登记或已被回收" });
    expect(queries.some((q) => q.includes("BEGIN TRANSACTION"))).toBe(false);
  });

  test("未登记主体不在列表即不触碰", async () => {
    const { db, queries } = fakeDb([]);
    const out = await runMonitorSubjectRenewal({ systemDb: db, subjects: [], now: () => NOW });
    expect(out).toMatchObject({ renewed: 0, skipped: 0, failed: 0 });
    expect(queries).toEqual([]);
  });
});
