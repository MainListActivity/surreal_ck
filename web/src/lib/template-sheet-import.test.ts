import { describe, expect, test } from "bun:test";
import type { GridColumnDef } from "@surreal-ck/shared/dto";
import {
  createTemplateSheetImportController,
  mapCsvHeadersToTemplateFields,
  normalizeTemplateImportRows,
} from "./template-sheet-import";
import { parseCsvImport } from "./csv-import";
import { ROSTER_COLUMN_DEFS } from "@surreal-ck/shared/workbook-system-specs";

describe("OIP-12 模板数据表 CSV 导入映射", () => {
  test("设备巡检历史表头按字段名、模板别名、宽松文本的优先级自动对位", () => {
    const targets: Array<{ column: GridColumnDef; aliases?: string[] }> = [
      {
        column: { key: "owner_name", label: "负责人姓名", fieldType: "text" },
        aliases: ["填报人", "负责人"],
      },
      {
        column: { key: "declared_amount", label: "登记金额", fieldType: "decimal" },
        aliases: ["事项登记金额"],
      },
      {
        column: { key: "review_status", label: "审核状态", fieldType: "single_select" },
        aliases: ["状态"],
      },
    ];

    expect(mapCsvHeadersToTemplateFields(
      ["填报人", "事项 登记金额", "审核状态", "无关列"],
      targets,
    )).toEqual([
      { sourceIndex: 0, sourceLabel: "填报人", targetKey: "owner_name", matchedBy: "alias" },
      { sourceIndex: 1, sourceLabel: "事项 登记金额", targetKey: "declared_amount", matchedBy: "relaxed" },
      { sourceIndex: 2, sourceLabel: "审核状态", targetKey: "review_status", matchedBy: "field-name" },
      { sourceIndex: 3, sourceLabel: "无关列", targetKey: null, matchedBy: null },
    ]);
  });

  test("精确字段名即使出现在别名列之后也优先占用目标字段", () => {
    const targets: Array<{ column: GridColumnDef; aliases?: string[] }> = [{
      column: { key: "review_status", label: "审核状态", fieldType: "single_select" },
      aliases: ["状态"],
    }];

    expect(mapCsvHeadersToTemplateFields(["状态", "审核状态"], targets)).toEqual([
      { sourceIndex: 0, sourceLabel: "状态", targetKey: null, matchedBy: null },
      { sourceIndex: 1, sourceLabel: "审核状态", targetKey: "review_status", matchedBy: "field-name" },
    ]);
  });

  test("按目标字段类型规整常见台账值，失败行保留原文件行号、字段和中文原因", () => {
    const targets: Array<{ column: GridColumnDef }> = [
      { column: { key: "amount", label: "登记金额", fieldType: "decimal" } },
      { column: { key: "count", label: "人数", fieldType: "number" } },
      { column: { key: "date", label: "登记日期", fieldType: "date" } },
      { column: { key: "missing", label: "是否缺失", fieldType: "checkbox" } },
      {
        column: {
          key: "status",
          label: "审核状态",
          fieldType: "single_select",
          options: ["待审核", "已确认"],
        },
      },
    ];
    const mappings = targets.map(({ column }, sourceIndex) => ({
      sourceIndex,
      sourceLabel: column.label,
      targetKey: column.key,
      matchedBy: "field-name" as const,
    }));

    expect(normalizeTemplateImportRows({
      rows: [
        ["￥1,234.50", "1,200", "2026/7/1", "是", "已 确认"],
        ["900", "2", "2026-07-02", "否", "已驳回"],
      ],
      mappings,
      targets,
    })).toEqual({
      records: [{
        rowNumber: 2,
        values: {
          amount: 1234.5,
          count: 1200,
          date: new Date("2026-07-01T00:00:00.000Z"),
          missing: true,
          status: "已确认",
        },
        sourceCells: ["￥1,234.50", "1,200", "2026/7/1", "是", "已 确认"],
      }],
      rejected: [{
        rowNumber: 3,
        field: "审核状态",
        reason: "值“已驳回”不在可选项中",
        sourceCells: ["900", "2", "2026-07-02", "否", "已驳回"],
      }],
    });
  });

  test("用户可覆盖或忽略映射，并且修正后只重试拒绝的原始行", async () => {
    const parsed = parseCsvImport(
      "填报人,事项登记金额,经办人,旧备注\n甲公司,1000,张三,保留\n乙公司,待确认,李四,忽略",
      "历史事项.csv",
    );
    const calls: Array<{ rows: string[][]; rowNumbers?: number[] }> = [];
    const controller = createTemplateSheetImportController({
      parsed,
      targets: [
        {
          column: { key: "owner_name", label: "负责人姓名", fieldType: "text" },
          aliases: ["填报人"],
        },
        {
          column: { key: "declared_amount", label: "登记金额", fieldType: "decimal" },
          aliases: ["事项登记金额"],
        },
        { column: { key: "contact_name", label: "联系人", fieldType: "text" } },
      ],
      importRows: async (input) => {
        calls.push({ rows: input.rows.map((row) => [...row]), rowNumbers: input.rowNumbers });
        if (!input.rowNumbers) {
          return {
            importedCount: 1,
            rejected: [{
              rowNumber: 3,
              field: "登记金额",
              reason: "值“待确认”不是有效金额/小数",
              sourceCells: [...input.rows[1]!],
            }],
          };
        }
        return { importedCount: 1, rejected: [] };
      },
    });

    controller.setMapping(2, "contact_name");
    controller.setMapping(3, null);
    await controller.importAll();
    controller.updateRejectedCell(3, 1, "900");
    await controller.retryRejected();

    expect(controller.snapshot.importedCount).toBe(2);
    expect(controller.snapshot.rejected).toEqual([]);
    expect(calls).toEqual([
      { rows: parsed.rows, rowNumbers: undefined },
      { rows: [["乙公司", "900", "李四", "忽略"]], rowNumbers: [3] },
    ]);
    expect(controller.snapshot.mappings.map(({ targetKey }) => targetKey)).toEqual([
      "owner_name",
      "declared_amount",
      "contact_name",
      null,
    ]);
  });
});


test("名册映射导入接受历史自然人写法，普通表同名字段不转换", () => {
  const column: GridColumnDef = { key: "subject_type", label: "主体类型", fieldType: "single_select", options: ["enterprise", "person", "individual"] };
  const mappings = mapCsvHeadersToTemplateFields(["主体类型"], [{ column }]);
  const input = { rows: [["自然人"], ["Natural person"], ["Individual"], ["Organization"], ["unknown"]], mappings };
  const result = normalizeTemplateImportRows({ ...input, targets: [{ column, tableName: "creditor_roster" }] });
  expect(result.records.map(item => item.values.subject_type)).toEqual(["person", "person", "person", "enterprise"]);
  expect(result.rejected).toHaveLength(1);
  expect(result.rejected[0]?.rowNumber).toBe(6);
  const custom = normalizeTemplateImportRows({ ...input, rows: [["individual"], ["自然人"]], targets: [{ column, tableName: "ent_custom" }] });
  expect(custom.records.map(item => item.values.subject_type)).toEqual(["individual"]);
  expect(custom.rejected).toHaveLength(1);
});

test("通用模板入口只给真实名册自动识别英文官方五列，冲突和普通自定义表不误配", () => {
  const headers = [" cREDITOR  TYPE ", " NAME ", "unique   id", "CONTACT PERSON", "Contact  details"];
  const targets = ROSTER_COLUMN_DEFS.map(column => ({ column, tableName: "creditor_roster" }));
  const mappings = mapCsvHeadersToTemplateFields(headers, targets);
  expect(mappings.map(mapping => mapping.targetKey)).toEqual(["subject_type", "name", "identity_code", "contact_name", "contact_channel"]);
  const result = normalizeTemplateImportRows({
    rows: [["Natural person", "Synthetic", "SYN-01", "", ""]], targets, mappings,
  });
  expect(result.rejected).toEqual([]);
  expect(result.records[0]?.values.subject_type).toBe("person");
  expect(mapCsvHeadersToTemplateFields(["Name", "Creditor name", "Unique ID"], targets).map(m => m.targetKey))
    .toEqual([null, null, "identity_code"]);
  expect(mapCsvHeadersToTemplateFields(headers, targets.map(target => ({ ...target, tableName: "ent_custom" }))).map(m => m.targetKey))
    .toEqual([null, null, null, null, null]);
  const customCollision = [...targets, { tableName: "creditor_roster", column: { key: "custom_name", label: "Name", fieldType: "text" as const } }];
  expect(mapCsvHeadersToTemplateFields(["Name", "Unique ID"], customCollision).map(m => m.targetKey)).toEqual([null, "identity_code"]);
});

test("原始CSV批次未知时保留已确认计数和源行，不重复发送", async () => {
  const parsed = parseCsvImport("Name\nA\nB\nC", "fixture.csv");
  let calls = 0;
  const controller = createTemplateSheetImportController({
    parsed, targets: [{ column: { key: "name", label: "Name", fieldType: "text" } }],
    async importRows() {
      calls++;
      return { importedCount: 1, outcomeUnknownCount: 1, writeIssue: { code: "unconfirmed" },
        rejected: [{ rowNumber: 3, field: "", reason: "pending", sourceCells: ["B"] },
                   { rowNumber: 4, field: "", reason: "not submitted", sourceCells: ["C"] }] };
    },
  });
  await controller.importAll();
  expect(controller.snapshot.importedCount).toBe(1);
  expect(controller.snapshot.outcomeUnknownCount).toBe(1);
  expect(controller.snapshot.rejected.map(row => row.sourceCells)).toEqual([["B"],["C"]]);
  await controller.retryRejected();
  await controller.importAll();
  expect(calls).toBe(1);
});
