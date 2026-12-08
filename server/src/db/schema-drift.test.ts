import { describe, expect, test } from "bun:test";
import {
  acceptedTypeNames,
  buildRepairSql,
  buildViolationQueries,
  formatDriftLines,
  isOptionalKind,
  parseTableFields,
  repairableDefault,
  scanTable,
  type DriftQueryClient,
  type FieldInfo,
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
