import { describe, expect, test } from "bun:test";
import {
  acceptedTypeNames,
  buildRepairSql,
  buildViolationQueries,
  deriveDeleteCountSql,
  extractPreflightRepairs,
  formatDriftLines,
  isOptionalKind,
  parseTableFields,
  repairableDefault,
  scanTable,
  type DriftQueryClient,
  type FieldInfo,
  buildTemplateCatalog,
  canHoldInsteadOfFailing,
  scanTemplateDrift,
} from "./schema-drift";

function field(partial: Partial<FieldInfo> & { name: string; kind: string }): FieldInfo {
  return { table: "t", hasValue: false, ...partial };
}

describe("parseTableFields", () => {
  const infoResult = [{
    fields: [
      { name: "key", kind: "string", readonly: false },
      { name: "quick_tasks", kind: "array<object>", default: "[]", default_always: false },
      { name: "label_en", kind: "none | string" },
      { name: "created_at", kind: "datetime", value: "time::now()", readonly: true },
      { name: "quick_tasks.*", kind: "object" },
      { name: "column_defs", kind: "any", default: "[]" },
    ],
  }];

  test("解析顶层字段并跳过嵌套 .*", () => {
    const fields = parseTableFields("wt", infoResult);
    expect(fields.map((f) => f.name)).toEqual(["key", "quick_tasks", "label_en", "created_at", "column_defs"]);
  });

  test("DEFAULT 与 VALUE 子句正确提取", () => {
    const fields = parseTableFields("wt", infoResult);
    const quickTasks = fields.find((f) => f.name === "quick_tasks")!;
    expect(quickTasks.defaultExpr).toBe("[]");
    const createdAt = fields.find((f) => f.name === "created_at")!;
    expect(createdAt.hasValue).toBe(true);
  });

  test("异常输入返回空数组", () => {
    expect(parseTableFields("t", null)).toEqual([]);
    expect(parseTableFields("t", [{}])).toEqual([]);
  });

  test("保留字字段名反引号归一化（生产误报实证）", () => {
    const fields = parseTableFields("t", [{
      fields: [
        { name: "`sequence`", kind: "int" },
        { name: "`before`", kind: "none | object" },
        { name: "normal", kind: "string" },
      ],
    }]);
    expect(fields.map((f) => f.name)).toEqual(["sequence", "before", "normal"]);
  });
});

describe("kind 分类", () => {
  test("option/any 为可选", () => {
    expect(isOptionalKind("none | string")).toBe(true);
    expect(isOptionalKind("any")).toBe(true);
    expect(isOptionalKind("string")).toBe(false);
    expect(isOptionalKind("array<object>")).toBe(false);
  });

  test("type::of 映射", () => {
    expect(acceptedTypeNames("string")).toEqual(["string"]);
    expect(acceptedTypeNames("array<object>")).toEqual(["array"]);
    expect(acceptedTypeNames("number")).toEqual(["int", "float", "decimal"]);
    expect(acceptedTypeNames("none | string")).toEqual(["string"]);
    expect(acceptedTypeNames("record<workspace>")).toEqual(["record"]);
    expect(acceptedTypeNames("any")).toBeNull();
    expect(acceptedTypeNames("duration")).toBeNull();
  });

  test("repairableDefault 只接受字面量", () => {
    expect(repairableDefault(field({ name: "a", kind: "array", defaultExpr: "[]" }))).toBe("[]");
    expect(repairableDefault(field({ name: "a", kind: "bool", defaultExpr: "false" }))).toBe("false");
    expect(repairableDefault(field({ name: "a", kind: "int", defaultExpr: "0" }))).toBe("0");
    expect(repairableDefault(field({ name: "a", kind: "string", defaultExpr: '"x"' }))).toBe('"x"');
    expect(repairableDefault(field({ name: "a", kind: "datetime", defaultExpr: "time::now()" }))).toBeUndefined();
    expect(repairableDefault(field({ name: "a", kind: "string" }))).toBeUndefined();
  });
});

describe("buildViolationQueries", () => {
  const fields = [
    field({ name: "key", kind: "string" }),
    field({ name: "quick_tasks", kind: "array<object>", defaultExpr: "[]" }),
    field({ name: "label_en", kind: "none | string" }),
    field({ name: "created_at", kind: "datetime", hasValue: true }),
    field({ name: "anything", kind: "any" }),
  ];

  test("缺必填检查：非 option、非 any、无 VALUE 才检查", () => {
    const q = buildViolationQueries("wt", fields);
    expect(q.missingChecks.map((c) => c.field)).toEqual(["key", "quick_tasks"]);
  });

  test("类型检查：option 字段也检查非 NONE 值类型，any 跳过", () => {
    const q = buildViolationQueries("wt", fields);
    const checked = q.mismatchChecks.map((c) => c.field);
    expect(checked).toContain("key");
    expect(checked).toContain("label_en");
    expect(checked).not.toContain("anything");
    expect(checked).not.toContain("created_at");
  });

  test("计数查询不含 object::keys（WHERE 内求值不可信，见实现注释）", () => {
    const q = buildViolationQueries("wt", fields);
    expect(q.countSql).not.toContain("object::keys");
    expect(q.countSql).toContain("GROUP ALL");
  });
});

describe("scanTable 与修复", () => {
  function mockClient(handler: (sql: string) => unknown): DriftQueryClient {
    return {
      query: (sql: string) => Promise.resolve(handler(sql)),
      use: () => Promise.resolve(undefined),
    };
  }

  const fields = [
    field({ name: "key", kind: "string" }),
    field({ name: "quick_tasks", kind: "array<object>", defaultExpr: "[]" }),
  ];

  test("无漂移返回 null", async () => {
    const client = mockClient((sql) => sql.includes("object::keys") ? [[]] : [[{ count: 0 }]]);
    expect(await scanTable(client, "db1", "wt", fields)).toBeNull();
  });

  test("缺带 DEFAULT 字段 → 可自动修复", async () => {
    const client = mockClient((sql) => {
      if (sql.includes(" OR ") && sql.includes("GROUP ALL")) return [[{ count: 3 }]];
      if (sql.includes("LIMIT 8")) return [[{ id: "wt:a" }, { id: "wt:b" }]];
      if (sql.includes("`quick_tasks` IS NONE")) return [[{ count: 3 }]];
      if (sql.includes("object::keys")) return [[]];
      return [[{ count: 0 }]];
    });
    const drift = await scanTable(client, "db1", "wt", fields);
    expect(drift).not.toBeNull();
    expect(drift!.repairableDefaults.quick_tasks).toBe("[]");
    expect(drift!.humanRequired).toEqual([]);
    expect(drift!.missingRequired.quick_tasks).toBe(3);
  });

  test("缺无 DEFAULT 字段 → 人工类", async () => {
    const client = mockClient((sql) => {
      if (sql.includes("LIMIT 8")) return [[{ id: "wt:a" }]];
      if (sql.includes("`key` IS NONE") && !sql.includes("OR")) return [[{ count: 2 }]];
      return [[{ count: 0 }]];
    });
    // 总计数需要非零：让总查询返回 2
    const counting = mockClient((sql) => {
      if (sql.includes("OR") && sql.includes("GROUP ALL")) return [[{ count: 2 }]];
      if (sql.includes("LIMIT 8")) return [[{ id: "wt:a" }]];
      if (sql.includes("`key` IS NONE") && sql.includes("GROUP ALL") && !sql.includes("OR")) return [[{ count: 2 }]];
      if (sql.includes("object::keys")) return [[]];
      return [[{ count: 0 }]];
    });
    void client;
    const drift = await scanTable(counting, "db1", "wt", fields);
    expect(drift!.humanRequired.some((h) => h.field === "key" && h.class === "missing-required")).toBe(true);
    expect(drift!.repairableDefaults.key).toBeUndefined();
  });

  test("buildRepairSql 幂等合流", () => {
    expect(buildRepairSql("wt", { quick_tasks: "[]", sort_order: "0" })).toBe(
      "UPDATE `wt` SET `quick_tasks` = `quick_tasks` ?? [], `sort_order` = `sort_order` ?? 0;",
    );
    expect(buildRepairSql("wt", {})).toBeNull();
  });
});

describe("formatDriftLines", () => {
  test("输出行含库/表/行数/字段与分类", () => {
    const lines = formatDriftLines({
      databases: 2,
      tables: 40,
      drifted: [{
        database: "ws_x",
        table: "workbook_template",
        rows: 1,
        sampleIds: ["workbook_template:abc"],
        missingRequired: { quick_tasks: 1 },
        typeMismatch: {},
        extraFieldRows: 0,
        extraFieldNames: [],
        repairableDefaults: { quick_tasks: "[]" },
        humanRequired: [],
      }],
      errors: [{ database: "ws_y", table: "t2", message: "boom" }],
    });
    expect(lines[0]).toContain("auto-repairable ws_x/workbook_template rows=1");
    expect(lines[0]).toContain("missing=quick_tasks×1");
    expect(lines[1]).toContain("ERROR ws_y/t2 boom");
  });
});

describe("预检修复块提取与计数推导", () => {
  test("extractPreflightRepairs 提取标记块并剥离注释", () => {
    const sql = `-- 头部注释
DEFINE FIELD x ON t TYPE int;
-- >>preflight-repair-begin
-- 块内注释也剥离
DELETE FROM chat_delivery WHERE owner_user IS NONE AND status = "running" AND created_at IS NONE;
-- >>preflight-repair-end
DEFINE FIELD y ON t TYPE int;`;
    const blocks = extractPreflightRepairs(sql);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("DELETE FROM chat_delivery");
    expect(blocks[0]).not.toContain("块内注释");
  });

  test("无标记或残缺标记返回空", () => {
    expect(extractPreflightRepairs("SELECT 1;")).toEqual([]);
    expect(extractPreflightRepairs("-- >>preflight-repair-begin\nSELECT 1;")).toEqual([]);
  });

  test("deriveDeleteCountSql 收窄 DELETE 可推导", () => {
    const block = `DELETE FROM chat_delivery WHERE owner_user IS NONE AND status = "running" AND created_at IS NONE;`;
    const derived = deriveDeleteCountSql(block);
    expect(derived?.table).toBe("chat_delivery");
    expect(derived?.countSql).toContain("SELECT count() FROM `chat_delivery` WHERE owner_user IS NONE");
    expect(derived?.countSql).toContain("GROUP ALL");
    expect(deriveDeleteCountSql("UPDATE t SET a = 1;")).toBeNull();
  });

  test("094 迁移文件含收窄三元组与标记块", async () => {
    const sql = await Bun.file(new URL("../../../shared/sql/workspace-template/094-chat-delivery-orphan-cleanup.surql", import.meta.url)).text();
    const blocks = extractPreflightRepairs(sql);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain('owner_user IS NONE AND status = "running" AND created_at IS NONE');
    expect(deriveDeleteCountSql(blocks[0])).not.toBeNull();
  });
});

test("模板比对：缺表与宽松表按待执行迁移能否先纠正来判定，缺字段只提示", async () => {
  const first = { version: 1, sql: "DEFINE TABLE IF NOT EXISTS log SCHEMAFULL;\nDEFINE FIELD IF NOT EXISTS actor ON TABLE log TYPE string;" };
  const addsField = { version: 2, sql: "DEFINE FIELD IF NOT EXISTS extra ON TABLE log TYPE object;" };
  const repairs = { version: 2, sql: "DEFINE TABLE IF NOT EXISTS log SCHEMAFULL;\nALTER TABLE log SCHEMAFULL;\nDEFINE FIELD IF NOT EXISTS extra ON TABLE log TYPE object;" };
  const scan = async (scripts: Array<{ version: number; sql: string }>, log?: { schemafull: boolean }) => {
    const { blocking, advisory } = await scanTemplateDrift({
      use: async () => undefined,
      query: async (sql) => sql.startsWith("INFO FOR DB")
        ? [{ tables: [{ name: "schema_version", schemafull: true }, { name: "customer_table", schemafull: false }, ...(log ? [{ name: "log", ...log }] : [])] }]
        : sql.startsWith("SELECT") ? [[1]] : [{ fields: [], indexes: [], events: [] }],
    }, "ns", "ws_x", buildTemplateCatalog(scripts));
    return { blocking, advisory };
  };
  expect(await scan([first, addsField])).toEqual({ blocking: ["log(missing)"], advisory: [] });
  expect(await scan([first, addsField], { schemafull: false })).toEqual({ blocking: ["log(schemaless)"], advisory: ["log.actor(fields)"] });
  expect(await scan([first, addsField], { schemafull: true })).toEqual({ blocking: [], advisory: ["log.actor(fields)"] });
  expect((await scan([first, repairs])).blocking).toEqual([]);
  expect((await scan([first, repairs], { schemafull: false })).blocking).toEqual([]);
});

test("预检只放行恰好一个工作区的问题；系统库、内容库或两个工作区仍停止", () => {
  expect(canHoldInsteadOfFailing(new Set(["ws_a"]))).toBeTrue();
  for (const databases of [[], ["_system"], ["platform_content"], ["ws_a", "ws_b"], ["ws_a", "_system"]]) {
    expect(canHoldInsteadOfFailing(new Set(databases))).toBeFalse();
  }
});
