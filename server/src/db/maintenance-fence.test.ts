import { afterEach, describe, expect, test } from "bun:test";
import { Surreal } from "surrealdb";
import {
  MaintenanceFencedError,
  createMaintenanceFenceProbe,
  installSurrealWriteFence,
  maintenanceActive,
  setMaintenanceFenceProbeForTests,
  sqlContainsWrite,
} from "./maintenance-fence";

installSurrealWriteFence();

function probeWith(active: boolean) {
  return { active: () => active, reset() {} };
}

afterEach(() => {
  setMaintenanceFenceProbeForTests(null);
});

describe("sqlContainsWrite", () => {
  test("纯读语句放行", () => {
    expect(sqlContainsWrite("SELECT * FROM workspace;")).toBe(false);
    expect(sqlContainsWrite("INFO FOR DB;")).toBe(false);
    expect(sqlContainsWrite("SELECT count() AS count FROM `update` GROUP ALL;")).toBe(false);
    expect(sqlContainsWrite("use ns x db y; SELECT 1;")).toBe(false);
  });

  test("写语句拦截", () => {
    expect(sqlContainsWrite("INSERT INTO t {a: 1};")).toBe(true);
    expect(sqlContainsWrite("UPDATE t SET a = 1;")).toBe(true);
    expect(sqlContainsWrite("DELETE t;")).toBe(true);
    expect(sqlContainsWrite("CREATE t SET a = 1;")).toBe(true);
    expect(sqlContainsWrite("UPSERT t SET a = 1;")).toBe(true);
    expect(sqlContainsWrite("RELATE a->e->b;")).toBe(true);
    expect(sqlContainsWrite("DEFINE TABLE t;")).toBe(true);
    expect(sqlContainsWrite("REMOVE TABLE t;")).toBe(true);
    expect(sqlContainsWrite("ALTER TABLE t;")).toBe(true);
    expect(sqlContainsWrite("REBUILD QUOTA ON DATABASE x;")).toBe(true);
    expect(sqlContainsWrite("BEGIN; SELECT 1; COMMIT;")).toBe(true);
  });

  test("读中夹写拦截", () => {
    expect(sqlContainsWrite("SELECT * FROM t; INSERT INTO t {a:1};")).toBe(true);
    expect(sqlContainsWrite("SELECT * FROM (UPDATE t SET a = 1);")).toBe(true);
  });

  test("字符串字面量与注释里的写关键字不触发", () => {
    expect(sqlContainsWrite("SELECT * FROM t WHERE note = 'please update soon';")).toBe(false);
    expect(sqlContainsWrite('SELECT * FROM t WHERE note = "delete this";')).toBe(false);
    expect(sqlContainsWrite("SELECT * FROM `update`;")).toBe(false);
    expect(sqlContainsWrite("-- insert into x\nSELECT * FROM t;")).toBe(false);
    expect(sqlContainsWrite("/* delete */ SELECT 1;")).toBe(false);
  });

  test("fn:: 调用按写处理（fail-closed）", () => {
    expect(sqlContainsWrite("SELECT fn::audit_log($x) FROM t;")).toBe(true);
  });

  test("转义引号不提前结束字符串", () => {
    expect(sqlContainsWrite(String.raw`SELECT * FROM t WHERE note = 'it\'s fine';`)).toBe(false);
    expect(sqlContainsWrite(String.raw`SELECT * FROM t WHERE note = 'it\'s' ; UPDATE t SET a=1;`)).toBe(true);
  });
});

describe("maintenance fence probe", () => {
  test("2 秒缓存内不重复 stat", () => {
    let calls = 0;
    let clock = 1000;
    const probe = createMaintenanceFenceProbe("/x", 2000, () => clock, () => {
      calls += 1;
      return true;
    });
    expect(probe.active()).toBe(true);
    expect(probe.active()).toBe(true);
    expect(calls).toBe(1);
    clock += 2000;
    expect(probe.active()).toBe(true);
    expect(calls).toBe(2);
  });

  test("文件缺失即不激活", () => {
    const probe = createMaintenanceFenceProbe("/x", 2000, Date.now, () => false);
    expect(probe.active()).toBe(false);
  });
});

describe("SDK 原型写围栏", () => {
  test("未激活时方法透传到原实现", async () => {
    setMaintenanceFenceProbeForTests(probeWith(false));
    const surreal = new Surreal();
    // 未连接时 select 会以连接错误失败；若抛的是 MaintenanceFencedError 则透传失效。
    try {
      await surreal.select("t" as never);
      expect.unreachable("select should fail without connection");
    } catch (error) {
      expect(error).not.toBeInstanceOf(MaintenanceFencedError);
    }
    await surreal.close().catch(() => {});
  });

  test("激活时写方法抛 MaintenanceFencedError", async () => {
    setMaintenanceFenceProbeForTests(probeWith(true));
    const surreal = new Surreal();
    for (const invoke of [
      () => surreal.create("t" as never, {} as never),
      () => surreal.insert("t" as never, {} as never),
      () => surreal.update("t" as never, {} as never),
      () => surreal.upsert("t" as never, {} as never),
      () => surreal.delete("t" as never),
      () => surreal.relate("a" as never, "e" as never, "b" as never),
      () => surreal.run("fn::x"),
    ]) {
      try {
        await (invoke() as Promise<unknown>);
        expect.unreachable("write method must be fenced");
      } catch (error) {
        expect(error).toBeInstanceOf(MaintenanceFencedError);
      }
    }
    await surreal.close().catch(() => {});
  });

  test("激活时 query 按内容判定", async () => {
    setMaintenanceFenceProbeForTests(probeWith(true));
    const surreal = new Surreal();
    try {
      surreal.query("INSERT INTO t {a: 1};" as never);
      expect.unreachable("write query must be fenced");
    } catch (error) {
      expect(error).toBeInstanceOf(MaintenanceFencedError);
    }
    // 读 query 不抛围栏错误（以连接错误落地，因为未连接）。
    const readQuery = surreal.query("SELECT * FROM t;" as never);
    try {
      await readQuery;
      expect.unreachable("read query should fail without connection");
    } catch (error) {
      expect(error).not.toBeInstanceOf(MaintenanceFencedError);
    }
    await surreal.close().catch(() => {});
  });

  test("激活时 transaction 抛 MaintenanceFencedError", async () => {
    setMaintenanceFenceProbeForTests(probeWith(true));
    const surreal = new Surreal();
    try {
      await (surreal as unknown as { transaction(fn: unknown): Promise<unknown> }).transaction(async () => {});
      expect.unreachable("transaction must be fenced");
    } catch (error) {
      expect(error).toBeInstanceOf(MaintenanceFencedError);
    }
    await surreal.close().catch(() => {});
  });

  test("补丁幂等且不破坏 maintenanceActive 默认值", () => {
    installSurrealWriteFence();
    installSurrealWriteFence();
    setMaintenanceFenceProbeForTests(null);
    expect(maintenanceActive()).toBe(false);
  });
});
