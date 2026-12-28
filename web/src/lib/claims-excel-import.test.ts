import { describe, expect, test } from "bun:test";
import * as XLSX from "xlsx";
import {
  buildLedgerXlsx,
  buildRosterXlsx,
  describeClaimsFieldSpec,
  detectClaimsFieldMapping,
  formatClaimsImportSummary,
  importCreditorRoster,
  importEnterpriseLedger,
  LEDGER_FIELD_SPEC,
  parseLedgerWorkbook,
  parseRosterWorkbook,
  ROSTER_FIELD_SPEC,
  validateLedgerRows,
  validateRosterRows,
  type ClaimsImportWriteResult,
  type ClaimsWorkbookRefs,
} from "./claims-excel-import";
import type { SurrealConn } from "./surreal";
import { SPREADSHEET_IMPORT_MAX_BYTES } from "./spreadsheet-import-limits";
import { claimsImportEn } from "./i18n/claims-import.en";
import { ROSTER_FIELD_KEYS } from "./creditor-roster-headers";
import { readFile } from "node:fs/promises";

function rosterRows(extra: Array<Array<string | number>> = []): string[][] {
  return [
    ["主体类型", "名称", "唯一识别码", "对接联系人", "联系方式"],
    ["企业", "华辰建设有限公司", "91320100MA01HC001X", "张明", "13800001001"],
    ["个人", "李某", "320102198805120018", "李某", "13800001003"],
    ...extra.map((row) => row.map(String)),
  ];
}

function ledgerRows(extra: Array<Array<string | number>> = []): string[][] {
  return [
    ["唯一识别码", "本金", "账面利息", "合同引用", "备注"],
    ["91320100MA01HC001X", "100000", "5000", "合同-001", ""],
    ...extra.map((row) => row.map(String)),
  ];
}

describe("claims excel 逐行校验", () => {
  test("企业缺对接联系人：拒绝并给出行号；合法行仍接受（部分成功）", async () => {
    const result = validateRosterRows(rosterRows([
      ["企业", "缺联系人公司", "91320100MA01HC002Y", "", "13900000000"],
    ]));
    expect(result.accepted.map((row) => row.record.identity_code)).toEqual([
      "91320100MA01HC001X",
      "320102198805120018",
    ]);
    expect(result.rejected).toEqual([
      { rowNumber: 4, field: "contact_name", reason: "企业行必须填写对接联系人" },
    ]);
  });

  test("个人行不要求对接联系人", async () => {
    const result = validateRosterRows([
      ["主体类型", "名称", "唯一识别码", "对接联系人", "联系方式"],
      ["个人", "王某", "320102199001010011", "", ""],
    ]);
    expect(result.rejected).toEqual([]);
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]!.record.contact_name).toBeNull();
  });

  test("识别码空或文件内重复：拒绝并给出行号", async () => {
    const result = validateRosterRows([
      ["主体类型", "名称", "唯一识别码", "对接联系人", "联系方式"],
      ["企业", "甲", "", "张", "1"],
      ["企业", "乙", "CODE-1", "李", "2"],
      ["个人", "丙", "CODE-1", "丙", "3"],
    ]);
    expect(result.accepted.map((row) => row.rowNumber)).toEqual([3]);
    expect(result.rejected).toEqual([
      { rowNumber: 2, field: "identity_code", reason: "唯一识别码不能为空" },
      { rowNumber: 4, field: "identity_code", reason: "唯一识别码在本文件名册内重复" },
    ]);
  });

  test("识别码与库内已有冲突：拒绝并给出行号", async () => {
    const result = validateRosterRows(rosterRows(), new Set(["91320100MA01HC001X"]));
    expect(result.accepted.map((row) => row.record.identity_code)).toEqual(["320102198805120018"]);
    expect(result.rejected).toEqual([
      { rowNumber: 2, field: "identity_code", reason: "唯一识别码与名册已有行冲突" },
    ]);
  });

  test("账面识别码不在名册：拒绝并给出行号", async () => {
    const result = validateLedgerRows(ledgerRows([
      ["UNKNOWN-CODE", "1", "0", "", ""],
      ["91320100MA01HC001X", "-1", "0", "", ""],
      ["91320100MA01HC001X", "abc", "0", "", ""],
    ]), new Set(["91320100MA01HC001X"]));
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]!.record.principal).toBe(100000);
    expect(result.rejected).toEqual([
      { rowNumber: 3, field: "identity_code", reason: "唯一识别码不在名册中" },
      { rowNumber: 4, field: "principal", reason: "本金不能为负数" },
      { rowNumber: 5, field: "principal", reason: "本金须为非负数字" },
    ]);
  });

  test("至少各一行成功：名册企业+个人，账面一条", async () => {
    const roster = validateRosterRows(rosterRows());
    expect(roster.rejected).toEqual([]);
    expect(roster.accepted).toHaveLength(2);
    const ledger = validateLedgerRows(ledgerRows(), new Set(
      roster.accepted.map((row) => row.record.identity_code),
    ));
    expect(ledger.rejected).toEqual([]);
    expect(ledger.accepted).toHaveLength(1);
  });

  test("200 行名册导入校验跑通", async () => {
    const dataRows: Array<Array<string | number>> = [];
    for (let i = 0; i < 200; i += 1) {
      const isEnterprise = i % 2 === 0;
      dataRows.push([
        isEnterprise ? "企业" : "个人",
        `债权人-${i}`,
        `ID-${String(i).padStart(4, "0")}`,
        isEnterprise ? `联系人-${i}` : "",
        `138${String(i).padStart(8, "0")}`,
      ]);
    }
    const result = validateRosterRows([
      ["主体类型", "名称", "唯一识别码", "对接联系人", "联系方式"],
      ...dataRows.map((row) => row.map(String)),
    ]);
    expect(result.rejected).toEqual([]);
    expect(result.accepted).toHaveLength(200);
  });

  test("xlsx 解析保留工作表名与表头，行号从 2 起", async () => {
    const rosterBuffer = await buildRosterXlsx([
      ["企业", "示例公司", "CODE-A", "张三", "1"],
    ]);
    const rosterParsed = await parseRosterWorkbook(rosterBuffer);
    expect(rosterParsed[0]).toEqual(["主体类型", "名称", "唯一识别码", "对接联系人", "联系方式"]);
    expect(validateRosterRows(rosterParsed).accepted[0]!.rowNumber).toBe(2);

    const ledgerBuffer = await buildLedgerXlsx([
      ["CODE-A", 10, 1, "c", "n"],
    ]);
    const ledgerParsed = await parseLedgerWorkbook(ledgerBuffer);
    expect(ledgerParsed[0]?.[0]).toBe("唯一识别码");
    expect(validateLedgerRows(ledgerParsed, new Set(["CODE-A"])).accepted[0]!.rowNumber).toBe(2);
  });

  test("债权名册/账面二进制 Excel 超过 10 MiB 时在解析前拒绝", async () => {
    const oversized = new Uint8Array(SPREADSHEET_IMPORT_MAX_BYTES + 1);
    oversized.set([0x50, 0x4b, 0x03, 0x04]);
    await expect(parseRosterWorkbook(oversized)).rejects.toThrow("超过 10.0 MiB 导入上限");
    await expect(parseLedgerWorkbook(oversized)).rejects.toThrow("超过 10.0 MiB 导入上限");
  });

  test("摘要文案包含行号", async () => {
    const summary = formatClaimsImportSummary({
      importedCount: 1,
      rejected: [{ rowNumber: 4, field: "contact_name", reason: "企业行必须填写对接联系人" }],
    });
    expect(summary).toContain("第 4 行");
    expect(summary).toContain("成功 1 行");
  });
});

describe("claims excel 列映射与官方字段要求（JJI-018）", () => {
  test("官方表头逐列一致时判定为精确匹配", async () => {
    const detection = detectClaimsFieldMapping(
      ["主体类型", "名称", "唯一识别码", "对接联系人", "联系方式"],
      ROSTER_FIELD_SPEC,
    );
    expect(detection.exact).toBe(true);
    expect(detection.missing).toEqual([]);
    expect(detection.unmapped).toEqual([]);
    expect(detection.columns).toEqual({
      subject_type: 0, name: 1, identity_code: 2, contact_name: 3, contact_channel: 4,
    });
  });

  test("真实英文 Excel 模板以及屏显五列自动识别，大小写与多余空格不影响", async () => {
    const fields = ROSTER_FIELD_KEYS.map(key => claimsImportEn.fieldLabels[key]);
    const buffer = await buildRosterXlsx([
      ["Organization", "Synthetic A", "ORG-01", "Synthetic Contact", "contact@example.invalid"],
      ["Natural person", "Synthetic B", "PERSON-01", "", ""],
    ], "en");
    const rows = await parseRosterWorkbook(buffer);
    expect(rows[0]).toEqual(fields);
    const expected = { subject_type: 0, name: 1, identity_code: 2, contact_name: 3, contact_channel: 4 };
    expect(detectClaimsFieldMapping(rows[0], ROSTER_FIELD_SPEC)).toMatchObject({
      columns: expected, missing: [], unmapped: [], ambiguous: [], exact: true,
    });
    const csv = new TextEncoder().encode([
      "  cREDITOR   TYPE , nAME,  UNIQUE  ID , CoNTact   PERSON , CONTACT    DETAILS ",
      "Organization,Synthetic A,ORG-02,Synthetic Contact,contact@example.invalid",
      "Natural person,Synthetic B,PERSON-02,,",
    ].join("\r\n"));
    const parsed = await parseRosterWorkbook(csv);
    expect(detectClaimsFieldMapping(parsed[0], ROSTER_FIELD_SPEC)).toMatchObject({
      columns: expected, missing: [], unmapped: [], ambiguous: [], exact: true,
    });
    // 不向校验器注入人工映射：英文官方模板和 CSV 自己就能正确映射并识别新个人编码。
    for (const input of [rows, parsed]) {
      const result = validateRosterRows(input);
      expect(result.rejected).toEqual([]);
      expect(result.accepted.map(row => row.record.subject_type)).toEqual(["enterprise", "person"]);
      expect(result.accepted[0]?.record.contact_name).toBe("Synthetic Contact");
      expect(result.accepted[0]?.record.contact_channel).toBe("contact@example.invalid");
    }
    // 中国模板仍使用实际既有静态资产并按原官方顺序识别。
    const chinese = await parseRosterWorkbook(await readFile(new URL("../../public/claims-reconciliation/creditor-roster.xlsx", import.meta.url)));
    expect(detectClaimsFieldMapping(chinese[0], ROSTER_FIELD_SPEC)).toMatchObject({ columns: expected, missing: [], ambiguous: [], exact: true });
  });

  test("中文官方名册和账面模板的示例可以顺序导入", async () => {
    const rosterFile = await readFile(new URL("../../public/claims-reconciliation/creditor-roster.xlsx", import.meta.url));
    const ledgerFile = await readFile(new URL("../../public/claims-reconciliation/enterprise-ledger.xlsx", import.meta.url));
    expect(rosterFile.equals(await readFile(new URL("../../../docs/claims-reconciliation/templates/creditor-roster.xlsx", import.meta.url)))).toBe(true);
    expect(ledgerFile.equals(await readFile(new URL("../../../docs/claims-reconciliation/templates/enterprise-ledger.xlsx", import.meta.url)))).toBe(true);

    const rows = await parseRosterWorkbook(rosterFile);
    expect(rows).toEqual([
      ["主体类型", "名称", "唯一识别码", "对接联系人", "联系方式"],
      ["企业", "示例企业", "EXAMPLE-ORG-001", "示例联系人", "example@example.invalid"],
      ["个人", "示例个人", "EXAMPLE-PERSON-001", "", ""],
    ]);
    expect(detectClaimsFieldMapping(rows[0], ROSTER_FIELD_SPEC)).toMatchObject({
      columns: { subject_type: 0, name: 1, identity_code: 2, contact_name: 3, contact_channel: 4 },
      missing: [], unmapped: [], ambiguous: [], exact: true,
    });
    const roster = validateRosterRows(rows);
    expect(roster.rejected).toEqual([]);
    expect(roster.accepted.map(row => row.record)).toEqual([
      { subject_type: "enterprise", name: "示例企业", identity_code: "EXAMPLE-ORG-001", contact_name: "示例联系人", contact_channel: "example@example.invalid" },
      { subject_type: "person", name: "示例个人", identity_code: "EXAMPLE-PERSON-001", contact_name: null, contact_channel: null },
    ]);
    const ledgerRows = await parseLedgerWorkbook(ledgerFile);
    expect(ledgerRows[0]).toEqual(["唯一识别码", "本金", "账面利息", "合同引用", "备注"]);
    const ledger = validateLedgerRows(ledgerRows, new Set(roster.accepted.map(row => row.record.identity_code)));
    expect(ledger.rejected).toEqual([]);
    expect(ledger.accepted).toHaveLength(1);
    expect(ledger.accepted[0]?.record).toMatchObject({ identity_code: "EXAMPLE-ORG-001", principal: 100000, book_interest: 5000 });
  });

  test("名册冲突来源列留给人工确认，不自动选第一个或推断冲突的主体类型", () => {
    const duplicate = detectClaimsFieldMapping(["Creditor type", "Subject type", "Name", "Creditor name", "Unique ID", "Contact person"], ROSTER_FIELD_SPEC);
    expect(duplicate.columns).toEqual({ identity_code: 4, contact_name: 5 });
    expect(duplicate.ambiguous).toEqual(["subject_type", "name"]);
    expect(duplicate.missing).toEqual(["name"]);
    expect(duplicate.sourceTargets).toEqual([null, null, null, null, "identity_code", "contact_name"]);
    const raw = validateRosterRows([
      ["Creditor type", "Subject type", "Name", "Unique ID"],
      ["Organization", "Person", "Synthetic", "ID-1"],
    ]);
    expect(raw.accepted).toEqual([]);
    expect(raw.rejected[0]?.field).toBe("header");
  });

  test("常见同义表头给出建议映射，并标出无法判定的列", async () => {
    const detection = detectClaimsFieldMapping(
      ["类型", "债权人名称", "识别码", "联系人", "电话", "备注"],
      ROSTER_FIELD_SPEC,
    );
    expect(detection.exact).toBe(false);
    expect(detection.missing).toEqual([]);
    expect(detection.columns).toEqual({
      subject_type: 0, name: 1, identity_code: 2, contact_name: 3, contact_channel: 4,
    });
    expect(detection.unmapped).toEqual([{ index: 5, header: "备注" }]);
  });

  test("缺少必填列时如实报告，不做猜测", async () => {
    const detection = detectClaimsFieldMapping(["类型", "备注"], ROSTER_FIELD_SPEC);
    expect(detection.missing).toEqual(["name", "identity_code"]);
    expect(detection.columns.subject_type).toBe(0);
  });

  test("严格校验仍然拒绝别名表头，并说明官方要求与映射入口", async () => {
    const result = validateRosterRows([
      ["类型", "债权人名称", "识别码", "联系人", "电话"],
      ["企业", "华辰建设有限公司", "91320100MA01HC001X", "张明", "13800000000"],
    ]);
    expect(result.accepted).toEqual([]);
    expect(result.rejected[0]?.field).toBe("header");
    expect(result.rejected[0]?.reason).toContain("主体类型");
    expect(result.rejected[0]?.reason).toContain("唯一识别码");
    expect(result.rejected[0]?.reason).toContain("列映射");
  });

  test("人工确认映射后按官方字段校验并接受数据行", async () => {
    const detection = detectClaimsFieldMapping(
      ["类型", "债权人名称", "识别码", "联系人", "电话"],
      ROSTER_FIELD_SPEC,
    );
    const result = validateRosterRows([
      ["类型", "债权人名称", "识别码", "联系人", "电话"],
      ["企业", "华辰建设有限公司", "91320100MA01HC001X", "张明", "13800000000"],
      ["企业", "缺联系人公司", "91320100MA01HC002Y", "", "13900000000"],
    ], new Set(), { columns: detection.columns });

    expect(result.accepted.map((row) => row.record.identity_code)).toEqual(["91320100MA01HC001X"]);
    expect(result.accepted[0]!.record.subject_type).toBe("enterprise");
    expect(result.accepted[0]!.record.name).toBe("华辰建设有限公司");
    expect(result.accepted[0]!.record.contact_name).toBe("张明");
    expect(result.rejected).toEqual([
      { rowNumber: 3, field: "contact_name", reason: "企业行必须填写对接联系人" },
    ]);
  });

  test("中英文自然人别名均按新个人编码导入，未知类型提示允许写法", () => {
    const rows = [
      ["主体类型", "名称", "唯一识别码", "对接联系人", "联系方式"],
      ["自然人", "合成甲", "SYN-A", "", ""],
      ["个人", "合成乙", "SYN-B", "", ""],
      ["Individual", "合成丙", "SYN-C", "", ""],
      ["Natural person", "合成丁", "SYN-D", "", ""],
      ["Person", "合成戊", "SYN-E", "", ""],
      ["Organization", "合成公司", "SYN-F", "合成联系人", ""],
      ["other", "合成未知", "SYN-G", "", ""],
    ];
    const result = validateRosterRows(rows);
    expect(result.accepted.map(item => item.record.subject_type)).toEqual(["person", "person", "person", "person", "person", "enterprise"]);
    expect(result.rejected).toEqual([{ rowNumber: 8, field: "subject_type", reason: "主体类型请填写「企业」或「个人」（也接受「自然人」）" }]);
  });

  test("映射缺少必填字段时拒绝整份文件", async () => {
    const result = validateRosterRows([
      ["类型", "债权人名称", "识别码"],
      ["企业", "华辰建设有限公司", "91320100MA01HC001X"],
    ], new Set(), { columns: { subject_type: 0, name: 1 } });
    expect(result.accepted).toEqual([]);
    expect(result.rejected[0]?.reason).toContain("唯一识别码");
  });

  test("账面别名映射同样可用，值校验不放宽", async () => {
    const detection = detectClaimsFieldMapping(
      ["识别码", "本金金额", "利息", "合同编号", "备注说明"],
      LEDGER_FIELD_SPEC,
    );
    const result = validateLedgerRows([
      ["识别码", "本金金额", "利息", "合同编号", "备注说明"],
      ["CODE-OK", "100000", "5000", "合同-001", ""],
      ["CODE-OK", "-1", "0", "", ""],
    ], new Set(["CODE-OK"]), { columns: detection.columns });

    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]!.record.principal).toBe(100000);
    expect(result.accepted[0]!.record.book_interest).toBe(5000);
    expect(result.rejected).toEqual([
      { rowNumber: 3, field: "principal", reason: "本金不能为负数" },
    ]);
  });

  test("字段要求说明标出必填项", async () => {
    const text = describeClaimsFieldSpec(ROSTER_FIELD_SPEC);
    expect(text).toContain("主体类型 /");
    expect(text).toContain("唯一识别码（必填）");
    expect(text).toContain("联系方式");
    expect(describeClaimsFieldSpec(LEDGER_FIELD_SPEC)).toContain("本金（必填）");
  });

  test("CSV 未映射主体类型时按识别码和名称推断，识别码按文本保留", async () => {
    const bytes = new TextEncoder().encode([
      "\uFEFF债权人名称,识别码,联系人",
      "华辰,91320100MA01HC001X,张明",
      "双河,92320100MA01HC001X,张明",
      "清源,93320100MA01HC001X,张明",
      "星海事务所,UNIT-01,李某",
      "王某,110102198805120018,",
      "赵某,000125,",
    ].join("\r\n"));
    const rows = await parseRosterWorkbook(bytes);
    const detection = detectClaimsFieldMapping(rows[0], ROSTER_FIELD_SPEC);
    expect(detection.missing).toEqual([]);
    const confirmed = validateRosterRows(rows, new Set(), { columns: detection.columns });
    expect(confirmed.rejected).toEqual([]);
    expect(confirmed.accepted.map(({ record }) => [record.identity_code, record.subject_type])).toEqual([
      ["91320100MA01HC001X", "enterprise"],
      ["92320100MA01HC001X", "enterprise"],
      ["93320100MA01HC001X", "enterprise"],
      ["UNIT-01", "enterprise"],
      ["110102198805120018", "person"],
      ["000125", "person"],
    ]);
    expect(validateRosterRows(rows)).toEqual(confirmed);
  });
});

describe("claims excel 写入（假连接）", () => {
  const refs: ClaimsWorkbookRefs = {
    workbookId: "workbook:claims",
    rosterSheetId: "sheet:roster",
    ledgerSheetId: "sheet:ledger",
  };
  function createFakeConn(seedCodes: string[] = []) {
    const created: Array<{ table: string; data: Record<string, unknown> }> = [];
    const sheets: Array<{ id: string; workbook: string; table_name: string }> = [];
    const queries: Array<{ sql: string; bindings?: Record<string, unknown> }> = [];

    const conn = {
      async query<T = unknown>(sql: string, bindings?: Record<string, unknown>): Promise<T[]> {
        queries.push({ sql, bindings });
        if (/FROM type::table\(\$tb\)/i.test(sql) && bindings?.tb === "creditor_roster") {
          return seedCodes.map((identity_code) => ({ identity_code })) as T[];
        }
        if (/FROM sheet WHERE table_name INSIDE/i.test(sql)) {
          return sheets as T[];
        }
        if (/BEGIN TRANSACTION/i.test(sql)) {
          if (bindings?.rosterTable === "creditor_roster") {
            sheets.push({
              id: "sheet:roster",
              workbook: "workbook:claims",
              table_name: "creditor_roster",
            });
          }
          if (bindings?.ledgerTable === "enterprise_ledger") {
            sheets.push({
              id: "sheet:ledger",
              workbook: "workbook:claims",
              table_name: "enterprise_ledger",
            });
          }
          return [] as T[];
        }
        return [] as T[];
      },
      async createRecord(table: string, data: Record<string, unknown>) {
        created.push({ table, data });
        return { id: `${table}:${created.length}`, ...data };
      },
      async transaction<T>(run: (tx: SurrealConn) => Promise<T>): Promise<T> {
        return run(conn as unknown as SurrealConn);
      },
    } as unknown as SurrealConn;

    return { conn, created, sheets, queries };
  }

  test("导入名册写入合法行并确保工作簿 sheet 指向 SCHEMAFULL 表", async () => {
    const fake = createFakeConn();
    const buffer = await buildRosterXlsx([
      ["企业", "华辰", "CODE-OK", "张明", "138"],
      ["企业", "坏行", "CODE-BAD", "", "139"],
      ["个人", "李某", "CODE-P", "", ""],
    ]);
    const result: ClaimsImportWriteResult = await importCreditorRoster(fake.conn, buffer, {
      ensureWorkbook: async () => {
        fake.queries.push({ sql: "绑定系统工作簿", bindings: { rosterTable: "creditor_roster" } });
        return refs;
      },
    });
    expect(result.importedCount).toBe(2);
    expect(result.rejected).toEqual([
      { rowNumber: 3, field: "contact_name", reason: "企业行必须填写对接联系人" },
    ]);
    expect(fake.created.map((row) => row.data.identity_code)).toEqual(["CODE-OK", "CODE-P"]);
    expect(result.workbookId).toBeTruthy();
    expect(fake.queries.some((q) => /table_name: \$rosterTable/.test(q.sql) || q.bindings?.rosterTable === "creditor_roster")).toBe(true);
  });

  test("按人工确认的映射导入别名表头的名册", async () => {
    const fake = createFakeConn();
    const buffer = await buildRosterXlsx([
      ["企业", "华辰", "CODE-OK", "张明", "138"],
    ]);
    const detection = detectClaimsFieldMapping(
      ["类型", "债权人名称", "识别码", "联系人", "电话"],
      ROSTER_FIELD_SPEC,
    );
    const result = await importCreditorRoster(fake.conn, buffer, {
      mapping: { columns: detection.columns },
      ensureWorkbook: async () => refs,
    });
    expect(result.importedCount).toBe(1);
    expect(fake.created[0]!.data).toMatchObject({
      subject_type: "enterprise",
      name: "华辰",
      identity_code: "CODE-OK",
      contact_name: "张明",
    });
  });

  test("导入账面拒绝名册外识别码，成功行写入 enterprise_ledger", async () => {
    const fake = createFakeConn(["CODE-OK"]);
    fake.sheets.push(
      { id: "sheet:roster", workbook: "workbook:claims", table_name: "creditor_roster" },
      { id: "sheet:ledger", workbook: "workbook:claims", table_name: "enterprise_ledger" },
    );
    const buffer = await buildLedgerXlsx([
      ["CODE-OK", 100, 1, "c1", ""],
      ["MISSING", 50, 0, "", ""],
    ]);
    const result = await importEnterpriseLedger(fake.conn, buffer, { ensureWorkbook: async () => refs });
    expect(result.importedCount).toBe(1);
    expect(result.rejected[0]).toMatchObject({ rowNumber: 3, field: "identity_code" });
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]!.table).toBe("enterprise_ledger");
    expect(fake.created[0]!.data.principal).toBe(100);
  });
});

describe("身份识别码高精度导入与有损拦截（JJI-NEW-002）", () => {
  test("UTF-8 无 BOM 与带 BOM CSV 完整保留 18 位身份证及前导零，不发生浮点舍入", async () => {
    const csvNoBom = [
      "主体类型,名称,唯一识别码,对接联系人,联系方式",
      "个人,陈志远,320102198504120319,,13800001111",
      "企业,苏州精密零件厂,001234567890123456,李工,13900002222",
    ].join("\r\n");

    for (const payload of [csvNoBom, `\uFEFF${csvNoBom}`]) {
      const bytes = new TextEncoder().encode(payload);
      const parsed = await parseRosterWorkbook(bytes);
      expect(parsed[0]).toEqual(["主体类型", "名称", "唯一识别码", "对接联系人", "联系方式"]);
      const validated = validateRosterRows(parsed);
      expect(validated.rejected).toEqual([]);
      expect(validated.accepted.map((row) => row.record.identity_code)).toEqual([
        "320102198504120319",
        "001234567890123456",
      ]);
    }

    const ledgerCsv = new TextEncoder().encode([
      "唯一识别码,本金,账面利息,合同引用,备注",
      "320102198504120319,18000,0,HT-01,无损",
    ].join("\n"));
    const ledgerParsed = await parseLedgerWorkbook(ledgerCsv);
    const ledgerValidated = validateLedgerRows(ledgerParsed, new Set(["320102198504120319"]));
    expect(ledgerValidated.rejected).toEqual([]);
    expect(ledgerValidated.accepted[0]!.record.identity_code).toBe("320102198504120319");
  });

  test("XLSX 文本格 18 位识别码无损保留；数值格超安全整数或科学计数法在校验时显式拒绝", async () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ["主体类型", "名称", "唯一识别码", "对接联系人", "联系方式"],
      ["个人", "文本无损行", "320102198504120319", "", "13800000001"],
      ["个人", "超安全整数数值行", 320102198504120300, "", "13800000002"],
      ["个人", "科学计数法行", "3.20102E+17", "", "13800000003"],
    ]);
    // 确保第 2 行第 3 列显式以字符串保存
    ws.C2 = { t: "s", v: "320102198504120319" };
    XLSX.utils.book_append_sheet(wb, ws, "名册");
    const buffer = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;

    const parsed = await parseRosterWorkbook(buffer);
    const validated = validateRosterRows(parsed);
    expect(validated.accepted.map((row) => row.record.identity_code)).toEqual(["320102198504120319"]);
    expect(validated.rejected).toEqual([
      {
        rowNumber: 3,
        field: "identity_code",
        reason: "唯一识别码在表格中被存为数值或科学计数法且可能已丢失精度，请在原表格中将该列设为文本格式后重新导出",
      },
      {
        rowNumber: 4,
        field: "identity_code",
        reason: "唯一识别码在表格中被存为数值或科学计数法且可能已丢失精度，请在原表格中将该列设为文本格式后重新导出",
      },
    ]);
  });
});


describe("专用名册及账面 Excel 日期单元格保真", () => {
  for (const date1904 of [false, true]) test(`日期系统 ${date1904 ? 1904 : 1900}：保持两种入口的文本日期及时间`, async () => {
    const workbook = XLSX.utils.book_new();
    const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
    const serial = (Date.UTC(2026, 11, 25) - epoch) / 86400000;
    // The specialized schemas have no date-typed fields; exercise their raw mapped input only.
    const sheet = XLSX.utils.aoa_to_sheet([
      ["列一", "列二", "列三"],
      [serial, serial + (12 * 3600 + 34 * 60 + 56) / 86400, "2026-12-25"],
    ]);
    sheet.A2!.z = "yyyy-mm-dd";
    sheet.B2!.z = "yyyy-mm-dd hh:mm:ss";
    workbook.Workbook = { WBProps: { date1904 } };
    XLSX.utils.book_append_sheet(workbook, sheet, "合成输入");
    const bytes = XLSX.write(workbook, { type: "array", bookType: "xlsx" });
    for (const parse of [parseRosterWorkbook, parseLedgerWorkbook]) {
      expect(await parse(bytes)).toEqual([
        ["列一", "列二", "列三"], ["2026-12-25", "2026-12-25T12:34:56", "2026-12-25"],
      ]);
    }
  });
});

test("名册和账面普通导入保留已确认行，拒绝或未知停止剩余写入", async () => {
  const roster = await buildRosterXlsx([
    ["个人", "合成甲", "SYN-ONE", "", ""],
    ["个人", "合成乙", "SYN-TWO", "", ""],
    ["个人", "合成丙", "SYN-THREE", "", ""],
  ]);
  const ledger = await buildLedgerXlsx([["SYN-ONE",1,0,"",""],["SYN-TWO",2,0,"",""],["SYN-THREE",3,0,"",""]]);
  for (const [data, run] of [[roster, importCreditorRoster], [ledger, importEnterpriseLedger]] as const) {
    for (const code of ["workbook-write-archived", "workbook-write-unconfirmed"]) {
      let calls = 0;
      let bindings = 0;
      const conn = {
        query: async () => run === importEnterpriseLedger ? ["SYN-ONE","SYN-TWO","SYN-THREE"].map(identity_code => ({identity_code})) : [],
        createRecord: async (table: string) => {
          if (++calls === 2) throw { code };
          return { id: `${table}:fixture_one` };
        },
      } as unknown as SurrealConn;
      const result = await run(conn, data, { ensureWorkbook: async () => {
        bindings++;
        throw new Error("should not bind a halted import");
      } });
      expect(result.importedCount).toBe(1);
      expect(result.rejected.map(row => [row.rowNumber, row.writeIssue?.code])).toEqual([
        [3, code.endsWith("archived") ? "workbook-archived" : "unconfirmed"], [4, "not-submitted"],
      ]);
      expect(result.outcomeUnknownCount ?? 0).toBe(code.endsWith("archived") ? 0 : 1);
      expect(calls).toBe(2);
      expect(bindings).toBe(0);
    }
  }
});
