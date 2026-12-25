import { describe, expect, test } from "bun:test";
import type { SurrealConn } from "./surreal";
import {
  createWorkbookTemplatesStore,
  quickTasksForSheet,
  recordToTemplate,
  templateSheetKeyForInstance,
  templateColumnDefs,
  templateSheetsForCreate,
} from "./workbook-templates";

function setup(rows: Array<Record<string, unknown>>) {
  const queries: string[] = [];
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const conn = {
    query: (async (sql: string) => {
      queries.push(sql);
      return rows;
    }) as SurrealConn["query"],
    updateRecord: async (id: string, patch: Record<string, unknown>) => {
      updates.push({ id, patch });
      return { id, ...patch };
    },
  } as SurrealConn;
  const store = createWorkbookTemplatesStore({ getConn: () => conn });
  return { store, queries, updates };
}

const caseRow = {
  id: "workbook_template:case",
  key: "case",
  label: "事项管理",
  description: "巡检 / 维保事项全流程台账",
  icon: "scale",
  accent: "#CC6B3A",
  default_name: "未命名事项库",
  column_defs: [{ key: "name", label: "事项名", field_type: "text", required: true }],
  builtin: true,
  sort_order: 10,
};

describe("recordToTemplate — snake_case → camelCase", () => {
  test("快捷任务按当前稳定数据表 key 筛选、保留风险类型并限制为五项", () => {
    const template = recordToTemplate({
      id: "workbook_template:operations",
      key: "operations",
      label: "运营台账",
      quick_tasks: [
        { key: "overview", label: "查看概览", task_text: "汇总当前数据", risk: "query" },
        { key: "find-open", label: "查找待处理", task_text: "查找待处理记录", sheet_keys: ["items"], risk: "query" },
        { key: "update-owner", label: "补全负责人", task_text: "补全负责人", sheet_keys: ["items"], risk: "write" },
        { key: "add-field", label: "增加字段", task_text: "增加优先级字段", sheet_keys: ["items"], risk: "ddl" },
        { key: "fifth", label: "第五项", task_text: "第五项任务", sheet_keys: ["items"], risk: "query" },
        { key: "sixth", label: "第六项", task_text: "第六项任务", sheet_keys: ["items"], risk: "query" },
        { key: "other", label: "其它表任务", task_text: "处理其它数据", sheet_keys: ["other"], risk: "query" },
      ],
    });

    expect(quickTasksForSheet(template, "items")).toEqual([
      { key: "overview", label: "查看概览", taskText: "汇总当前数据", risk: "query", sheetKeys: [] },
      { key: "find-open", label: "查找待处理", taskText: "查找待处理记录", risk: "query", sheetKeys: ["items"] },
      { key: "update-owner", label: "补全负责人", taskText: "补全负责人", risk: "write", sheetKeys: ["items"] },
      { key: "add-field", label: "增加字段", taskText: "增加优先级字段", risk: "ddl", sheetKeys: ["items"] },
      { key: "fifth", label: "第五项", taskText: "第五项任务", risk: "query", sheetKeys: ["items"] },
    ]);
    expect(quickTasksForSheet(undefined, "items")).toEqual([]);
  });

  test("默认仪表盘声明保留稳定数据表 key 与 DashboardWidget 结构", () => {
    const template = recordToTemplate({
      id: "workbook_template:items",
      key: "items",
      label: "设备巡检管理",
      sheet_defs: [{
        key: "owners",
        label: "负责人表",
        column_defs: [{ key: "claim_amount", label: "登记金额", field_type: "currency" }],
      }],
      default_dashboard: {
        title: "事项审核概览",
        slug: "claims-overview",
        widgets: [{
          id: "total-claims",
          title: "总登记金额",
          viewType: "kpi",
          spec: {
            sourceTables: ["owners"],
            baseTable: "owners",
            metric: { op: "sum", field: "claim_amount" },
          },
          grid: { x: 0, y: 0, w: 6, h: 1 },
        }],
      },
    });

    expect(template.defaultDashboard).toEqual({
      title: "事项审核概览",
      slug: "claims-overview",
      widgets: [{
        id: "total-claims",
        title: "总登记金额",
        viewType: "kpi",
        spec: {
          sourceTables: ["owners"],
          baseTable: "owners",
          metric: { op: "sum", field: "claim_amount" },
        },
        grid: { x: 0, y: 0, w: 6, h: 1 },
      }],
    });
  });

  test("新模板包保留单数据表的稳定 key、展示名、字段和 Excel 列别名", () => {
    const template = recordToTemplate({
      id: "workbook_template:items",
      key: "items",
      label: "设备巡检管理",
      sheet_defs: [{
        key: "owners",
        label: "负责人表",
        column_defs: [{
          key: "owner_name",
          label: "负责人姓名",
          field_type: "text",
          required: true,
          aliases: ["填报人", "负责人"],
        }],
      }],
    });

    expect(template.sheets).toEqual([{
      key: "owners",
      label: "负责人表",
      columnDefs: [{
        key: "owner_name",
        label: "负责人姓名",
        field_type: "text",
        required: true,
        aliases: ["填报人", "负责人"],
      }],
    }]);
  });

  test("展示元数据与列定义都被裁出，builtin/sort_order 规范化", () => {
    expect(recordToTemplate(caseRow)).toEqual({
      id: "workbook_template:case",
      key: "case",
      label: "事项管理",
      description: "巡检 / 维保事项全流程台账",
      icon: "scale",
      accent: "#CC6B3A",
      defaultName: "未命名事项库",
      columnDefs: [{ key: "name", label: "事项名", field_type: "text", required: true }],
      sheets: [],
      builtin: true,
      sortOrder: 10,
    });
  });

  test("缺省字段回退：无 icon/accent/default_name 不报错，builtin 默认 false", () => {
    const t = recordToTemplate({ id: "workbook_template:x", key: "x", label: "X" });
    expect(t.icon).toBeUndefined();
    expect(t.accent).toBeUndefined();
    expect(t.builtin).toBe(false);
    expect(t.sortOrder).toBe(0);
    expect(t.columnDefs).toEqual([]);
  });
});

describe("templateColumnDefs — stored → GridColumnDef", () => {
  test("旧模板实例没有稳定 key 时按模板表名或创建顺序恢复，显式 key 始终优先", () => {
    const template = recordToTemplate({
      id: "workbook_template:operations",
      key: "operations",
      label: "运营台账",
      sheet_defs: [
        { key: "items", label: "事项", column_defs: [] },
        { key: "owners", label: "负责人", column_defs: [] },
      ],
    });
    const instanceSheets = [
      { id: "sheet:a", label: "事项" },
      { id: "sheet:b", label: "已重命名负责人表" },
    ];

    expect(templateSheetKeyForInstance(template, instanceSheets[0], instanceSheets)).toBe("items");
    expect(templateSheetKeyForInstance(template, instanceSheets[1], instanceSheets)).toBe("owners");
    expect(templateSheetKeyForInstance(
      template,
      { ...instanceSheets[1], templateSheetKey: "explicit" },
      instanceSheets,
    )).toBe("explicit");
  });

  test("多数据表模板把每张表的展示名和字段都转为创建输入", () => {
    const template = recordToTemplate({
      id: "workbook_template:items",
      key: "items",
      label: "设备巡检管理",
      sheet_defs: [
        {
          key: "owners",
          label: "负责人表",
          column_defs: [{ key: "owner_name", label: "负责人姓名", field_type: "text" }],
        },
        {
          key: "materials",
          label: "证据材料表",
          column_defs: [{ key: "material_name", label: "材料名称", field_type: "text" }],
        },
      ],
    });

    expect(templateSheetsForCreate(template)).toEqual([
      {
        key: "owners",
        label: "负责人表",
        columns: [expect.objectContaining({ key: "owner_name", fieldType: "text" })],
      },
      {
        key: "materials",
        label: "证据材料表",
        columns: [expect.objectContaining({ key: "material_name", fieldType: "text" })],
      },
    ]);
  });

  test("跨数据表引用声明转换为实例化专用 key，不伪装成运行时目标表", () => {
    const template = recordToTemplate({
      id: "workbook_template:items",
      key: "items",
      label: "设备巡检管理",
      sheet_defs: [
        {
          key: "owners",
          label: "负责人表",
          column_defs: [{ key: "name", label: "名称", field_type: "text" }],
        },
        {
          key: "materials",
          label: "证据材料表",
          column_defs: [{
            key: "owner",
            label: "关联负责人",
            field_type: "reference",
            reference_sheet_key: "owners",
          }],
        },
      ],
    });

    expect(templateSheetsForCreate(template)[1]?.columns[0]).toEqual(expect.objectContaining({
      fieldType: "reference",
      referenceSheetKey: "owners",
      referenceTable: undefined,
    }));
  });

  test("每张数据表的样例记录与稳定跨表引用被转换为创建输入", () => {
    const template = recordToTemplate({
      id: "workbook_template:items",
      key: "items",
      label: "设备巡检管理",
      sheet_defs: [
        {
          key: "owners",
          label: "负责人表",
          column_defs: [{ key: "name", label: "名称", field_type: "text" }],
          sample_records: [{ key: "owner-a", values: { name: "甲公司" } }],
        },
        {
          key: "materials",
          label: "证据材料表",
          column_defs: [{
            key: "owner",
            label: "关联负责人",
            field_type: "reference",
            reference_sheet_key: "owners",
          }],
          sample_records: [{
            key: "material-a",
            values: { owner: { sheet_key: "owners", record_key: "owner-a" } },
          }],
        },
      ],
    });

    expect(templateSheetsForCreate(template)).toEqual([
      expect.objectContaining({
        key: "owners",
        sampleRecords: [{ key: "owner-a", values: { name: "甲公司" } }],
      }),
      expect.objectContaining({
        key: "materials",
        sampleRecords: [{
          key: "material-a",
          values: { owner: { sheetKey: "owners", recordKey: "owner-a" } },
        }],
      }),
    ]);
  });

  test("新模板包从首个数据表取实例化字段", () => {
    const template = recordToTemplate({
      id: "workbook_template:items",
      key: "items",
      label: "设备巡检管理",
      column_defs: [],
      sheet_defs: [{
        key: "owners",
        label: "负责人表",
        column_defs: [
          { key: "owner_name", label: "负责人姓名", field_type: "text", required: true },
          { key: "claim_amount", label: "登记金额", field_type: "decimal" },
        ],
      }],
    });

    expect(templateColumnDefs(template)).toEqual([
      expect.objectContaining({ key: "owner_name", label: "负责人姓名", fieldType: "text", required: true }),
      expect.objectContaining({ key: "claim_amount", label: "登记金额", fieldType: "decimal" }),
    ]);
  });

  test("把模板存储列定义转成建表用的 camelCase 列", () => {
    const t = recordToTemplate(caseRow);
    expect(templateColumnDefs(t)).toEqual([
      expect.objectContaining({ key: "name", label: "事项名", fieldType: "text", required: true }),
    ]);
  });
});

describe("createWorkbookTemplatesStore — 直连读模板", () => {
  test("SELECT FROM workbook_template ORDER BY sort_order，记录裁成模板", async () => {
    const { store, queries } = setup([caseRow]);
    await store.load();
    expect(queries[0]).toMatch(/FROM workbook_template/i);
    expect(queries[0]).toMatch(/ORDER BY sort_order/i);
    expect(store.templates).toHaveLength(1);
    expect(store.byKey("case")?.label).toBe("事项管理");
    expect(store.byKey("missing")).toBeUndefined();
  });

  test("查询抛错 → error 落到 state，列表保持空", async () => {
    const broken = createWorkbookTemplatesStore({
      getConn: () => ({ query: async () => { throw new Error("boom"); } }) as unknown as SurrealConn,
    });
    await broken.load();
    expect(broken.error).not.toBeNull();
    expect(broken.templates).toEqual([]);
  });

  test("管理员保存前校验规则字段，并把受限配置写回模板记录", async () => {
    const row = {
      ...caseRow,
      sheet_defs: [{ key: "cases", label: "事项", column_defs: caseRow.column_defs }],
    };
    const { store, updates } = setup([row]);
    await store.load();
    await store.saveCheckRules(caseRow.id, { version: "v2", rules: [{
      key: "same_name", type: "duplicate", sheetKey: "cases", fields: ["name"],
      minimumGroupSize: 2, explanation: "事项名相同，需人工核验",
    }] });

    expect(updates[0]).toMatchObject({ id: caseRow.id, patch: { check_rules: { version: "v2" } } });
    expect(store.byKey("case")?.checkRules?.version).toBe("v2");
    await expect(store.saveCheckRules(caseRow.id, { version: "v3", rules: [{
      key: "bad", type: "duplicate", sheetKey: "cases", fields: ["unknown"], explanation: "错误",
    }] })).rejects.toThrow("不存在的字段");
  });
});

describe("新实例的日期格式", () => {
  test("普通未指定日期格式的模板列默认纯日；已明确的时刻及债权真实提交时间不改", () => {
    const generic = recordToTemplate({
      ...caseRow,
      column_defs: [
        { key: "date", label: "业务日期", field_type: "date" },
        { key: "timestamp", label: "实际时刻", field_type: "date", date_format: "YYYY-MM-DD HH:mm:ss" },
      ],
    });
    expect(templateColumnDefs(generic).map((column) => column.dateFormat)).toEqual([
      "YYYY-MM-DD", "YYYY-MM-DD HH:mm:ss",
    ]);
    const claims = recordToTemplate({
      ...caseRow, key: "bankruptcy-claims",
      column_defs: [{ key: "declared_date", label: "申报时间", field_type: "date" }],
    });
    expect(templateColumnDefs(claims)[0]?.dateFormat).toBe("YYYY-MM-DD HH:mm:ss");
    expect(claims.columnDefs[0]?.date_format).toBeUndefined();
  });
});
