import { expect, test } from "bun:test";
import { detectClaimsFieldMapping, parseRosterWorkbook, ROSTER_FIELD_SPEC } from "./claims-excel-import";
import { importableColumns, readSheetAsCsv, sheetRowsToCsv, SHEET_IMPORT_MAX_ROWS, type LedgerSheetOption } from "./claims-sheet-source";
import type { SurrealConn } from "./surreal";

const columns = [
  { key: "creditor_name", label: "债权人名称", field_type: "text" },
  { key: "id_type", label: "证件类型", field_type: "single_select" },
  { key: "id_number", label: "证件号码", field_type: "text" },
  { key: "contact", label: "联系人", field_type: "text" },
  { key: "phone", label: "联系方式", field_type: "text" },
  { key: "claims", label: "申报", field_type: "reference" },
];

test("引用列不带入名册来源", async () => {
  expect(importableColumns(columns).map(({ key }) => key)).toEqual(["creditor_name", "id_type", "id_number", "contact", "phone"]);
});

test("台账行转成 CSV 后能被名册解析，并自动建议映射", async () => {
  const csv = sheetRowsToCsv(importableColumns(columns), [
    { creditor_name: "远航供应链有限公司", id_type: "统一社会信用代码", id_number: "91320100MA02YH0001", contact: "王莉", phone: 13800001002 },
    { creditor_name: "盛达, 企业\"咨询\"中心", id_number: "92320100MA05SD0002" },
    { creditor_name: "", id_number: null },
  ]);
  const rows = await parseRosterWorkbook(new TextEncoder().encode(csv));
  expect(rows).toHaveLength(3);
  expect(rows[2]?.[0]).toBe('盛达, 企业"咨询"中心');
  const detection = detectClaimsFieldMapping(rows[0], ROSTER_FIELD_SPEC);
  expect(detection.sourceTargets[0]).toBe("name");
  expect(detection.sourceTargets[2]).toBe("identity_code");
  expect(detection.sourceTargets[3]).toBe("contact_name");
  expect(detection.sourceTargets[4]).toBe("contact_channel");
});

test("超过上限时拒绝并提示改用文件导入", async () => {
  const sheet: LedgerSheetOption = { id: "sheet:a", label: "债权人", tableName: "ent_a", columns: importableColumns(columns) };
  const conn = { query: async () => Array.from({ length: SHEET_IMPORT_MAX_ROWS + 1 }, () => ({ creditor_name: "x" })) } as unknown as SurrealConn;
  await expect(readSheetAsCsv(conn, sheet)).rejects.toThrow("请导出为文件后用「导入名册」上传");
});
