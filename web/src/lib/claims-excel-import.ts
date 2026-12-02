/**
 * 11.1 债权对账：管理人 Excel 名册 / 账面导入。
 * 校验规则见 docs/claims-reconciliation/excel-templates.md 与 data-model.md。
 * 成功行写入 SCHEMAFULL 表；失败行带 Excel 行号拒绝（表头为第 1 行，首条数据为第 2 行）。
 * 部分成功：合法行写入，非法行不写入。
 */
import * as XLSX from "xlsx";
import type { GridColumnDef, RecordIdString } from "@surreal-ck/shared/dto";
import { gridColumnToStoredDef } from "@surreal-ck/shared/field-schema";
import { omitNullishSurrealFields } from "@surreal-ck/shared/surreal-values";
import { parseCsvRows } from "./csv-import";
import type { SurrealConn } from "./surreal";
import { toRecordId } from "./record-id";

export const CREDITOR_ROSTER_TABLE = "creditor_roster";
export const ENTERPRISE_LEDGER_TABLE = "enterprise_ledger";
export const CLAIMS_WORKBOOK_NAME = "债权对账";
export const ROSTER_SHEET_LABEL = "债权人名册";
export const LEDGER_SHEET_LABEL = "企业账面";

export const ROSTER_TEMPLATE_PATH = "/claims-reconciliation/creditor-roster.xlsx";
export const LEDGER_TEMPLATE_PATH = "/claims-reconciliation/enterprise-ledger.xlsx";

export const ROSTER_EXPECTED_HEADERS = [
  "主体类型",
  "名称",
  "唯一识别码",
  "对接联系人",
  "联系方式",
] as const;

export const LEDGER_EXPECTED_HEADERS = [
  "唯一识别码",
  "本金",
  "账面利息",
  "合同引用",
  "备注",
] as const;

/** 缺少即拒绝整份文件的字段。 */
export const ROSTER_REQUIRED_FIELDS = ["name", "identity_code"] as const;
export const LEDGER_REQUIRED_FIELDS = ["identity_code", "principal", "book_interest"] as const;

/** 官方字段 key → 官方表头文案。 */
export const ROSTER_FIELD_LABELS: Record<string, string> = {
  subject_type: "主体类型",
  name: "名称",
  identity_code: "唯一识别码",
  contact_name: "对接联系人",
  contact_channel: "联系方式",
};

export const LEDGER_FIELD_LABELS: Record<string, string> = {
  identity_code: "唯一识别码",
  principal: "本金",
  book_interest: "账面利息",
  contract_ref: "合同引用",
  note: "备注",
};

/**
 * 常见同义表头 → 官方字段 key。
 *
 * 导入前界面用这张表给出建议映射，用户人工确认后才按映射导入；
 * 缺少主体类型列时按识别码与名称推断，已映射字段按原值校验。
 */
export const ROSTER_FIELD_ALIASES: Record<string, readonly string[]> = {
  subject_type: ["主体类型", "类型", "债权人类型", "主体类别", "类别", "主体"],
  name: ["名称", "债权人名称", "债权人", "主体名称", "单位名称", "公司名称", "姓名"],
  identity_code: ["唯一识别码", "识别码", "唯一标识", "统一社会信用代码", "社会信用代码", "身份证号", "身份证号码", "证件号", "证件号码", "主体识别码"],
  contact_name: ["对接联系人", "联系人", "对接人", "联系人姓名"],
  contact_channel: ["联系方式", "联系渠道", "联系电话", "电话", "手机号", "手机", "邮箱", "联系邮箱"],
};

export const LEDGER_FIELD_ALIASES: Record<string, readonly string[]> = {
  identity_code: ["唯一识别码", "识别码", "唯一标识", "统一社会信用代码", "社会信用代码", "身份证号", "身份证号码", "证件号", "证件号码", "主体识别码"],
  principal: ["本金", "本金金额", "本金余额", "债权本金"],
  book_interest: ["账面利息", "利息", "利息金额", "账面利息额", "应付利息"],
  contract_ref: ["合同引用", "合同编号", "合同号", "合同", "合同依据"],
  note: ["备注", "备注说明", "备注信息", "说明"],
};

/** 人工确认后的列映射：官方字段 key → 源文件列下标。 */
export type ClaimsFieldMapping = {
  columns: Record<string, number>;
};

export type ClaimsMappingDetection = {
  /** 建议映射：官方字段 key → 源文件列下标。 */
  columns: Record<string, number>;
  /** 每个源列对应的官方字段 key；未映射为 null。 */
  sourceTargets: Array<string | null>;
  /** 需要人工选择的列（表头无法自动判定）。 */
  unmapped: Array<{ index: number; header: string }>;
  /** 缺少的必填官方字段 key。 */
  missing: string[];
  /** 表头与官方列名完全一致。 */
  exact: boolean;
};

export type ClaimsSubjectType = "enterprise" | "person" | "individual";

export type ClaimsImportRejectedRow = {
  rowNumber: number;
  field: string;
  reason: string;
};

export type CreditorRosterRecord = {
  subject_type: ClaimsSubjectType;
  name: string;
  identity_code: string;
  contact_name: string | null;
  contact_channel: string | null;
};

export type EnterpriseLedgerRecord = {
  identity_code: string;
  principal: number;
  book_interest: number;
  contract_ref: string | null;
  note: string | null;
};

export type RosterValidateResult = {
  accepted: Array<{ rowNumber: number; record: CreditorRosterRecord }>;
  rejected: ClaimsImportRejectedRow[];
};

export type LedgerValidateResult = {
  accepted: Array<{ rowNumber: number; record: EnterpriseLedgerRecord }>;
  rejected: ClaimsImportRejectedRow[];
};

export type ClaimsImportWriteResult = {
  importedCount: number;
  rejected: ClaimsImportRejectedRow[];
  workbookId: RecordIdString | null;
  rosterSheetId: RecordIdString | null;
  ledgerSheetId: RecordIdString | null;
};

export const ROSTER_COLUMN_DEFS: GridColumnDef[] = [
  { key: "subject_type", label: "主体类型", fieldType: "single_select", required: true, options: ["enterprise", "person", "individual"] },
  { key: "name", label: "名称", fieldType: "text", required: true },
  { key: "identity_code", label: "唯一识别码", fieldType: "text", required: true },
  { key: "contact_name", label: "对接联系人", fieldType: "text", required: false },
  { key: "contact_channel", label: "联系方式", fieldType: "text", required: false },
];

export const LEDGER_COLUMN_DEFS: GridColumnDef[] = [
  { key: "identity_code", label: "唯一识别码", fieldType: "text", required: true },
  { key: "principal", label: "本金", fieldType: "decimal", required: true, constraints: { min: 0 } },
  { key: "book_interest", label: "账面利息", fieldType: "decimal", required: true, constraints: { min: 0 } },
  { key: "contract_ref", label: "合同引用", fieldType: "text", required: false },
  { key: "note", label: "备注", fieldType: "text", required: false },
];

function cellText(value: unknown): string {
  if (value == null) return "";
  if (value instanceof Date) {
    const year = value.getUTCFullYear();
    const month = String(value.getUTCMonth() + 1).padStart(2, "0");
    const day = String(value.getUTCDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return String(value).trim();
}

function optionalText(value: string): string | null {
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseAmount(raw: string): number | null {
  const cleaned = raw.replace(/[￥¥$€£,\s]/gu, "").trim();
  if (!cleaned) return null;
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(cleaned)) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  return n;
}

function mapSubjectType(raw: string): ClaimsSubjectType | null {
  const value = raw.trim();
  if (value === "企业" || value === "enterprise") return "enterprise";
  if (value === "个人" || value === "person") return "person";
  if (value === "individual") return "individual";
  return null;
}

function inferSubjectType(identityCode: string, name: string): ClaimsSubjectType {
  const isEnterpriseCode = /^9[1239][0-9A-HJ-NP-RTUW-Y]{16}$/iu.test(identityCode);
  const isEnterpriseName = /公司|厂|有限|集团|合作社|事务所/u.test(name);
  return isEnterpriseCode || isEnterpriseName ? "enterprise" : "individual";
}

const SCIENTIFIC_NOTATION_RE = /^[+-]?\d+(?:\.\d+)?[eE][+-]?\d+$/u;
const PRECISION_LOSS_REASON = "唯一识别码在表格中被存为数值或科学计数法且可能已丢失精度，请在原表格中将该列设为文本格式后重新导出";
const precisionLostCellsByRows = new WeakMap<string[][], Set<string>>();

function toBytes(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array
    ? data
    : new Uint8Array(data);
}

/** 识别 ZIP (XLSX) 或 OLE2 (XLS) 二进制工作簿；其余输入按 UTF-8 CSV 文本无损解析。 */
function isBinarySpreadsheet(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  const isOle2 = bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
  return isZip || isOle2;
}

function isPrecisionLostNumericCell(cell: XLSX.CellObject): boolean {
  if (cell.t !== "n" || typeof cell.v !== "number") return false;
  if (!Number.isFinite(cell.v) || Math.abs(cell.v) > Number.MAX_SAFE_INTEGER) return true;
  return typeof cell.w === "string" && SCIENTIFIC_NOTATION_RE.test(cell.w.trim());
}

function hasIdentityPrecisionLoss(rows: string[][], rowIndex: number, columnIndex: number | undefined, identityCode: string): boolean {
  if (SCIENTIFIC_NOTATION_RE.test(identityCode)) return true;
  if (columnIndex === undefined) return false;
  return precisionLostCellsByRows.get(rows)?.has(`${rowIndex}:${columnIndex}`) ?? false;
}

function parseCsvSheetRows(bytes: Uint8Array): string[][] {
  const decoded = new TextDecoder("utf-8").decode(bytes);
  const text = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
  return parseCsvRows(text)
    .map((row) => row.map((cell) => cell.trim()))
    .filter((row) => row.some((cell) => cell.length > 0));
}

function sheetRows(data: ArrayBuffer | Uint8Array, expectedSheetName: string): string[][] {
  const bytes = toBytes(data);
  if (!isBinarySpreadsheet(bytes)) {
    return parseCsvSheetRows(bytes);
  }

  const workbook = XLSX.read(bytes, { type: "array", cellDates: true, cellText: true });
  const sheetName = workbook.SheetNames.find((name) => name === expectedSheetName)
    ?? workbook.SheetNames[0];
  if (!sheetName) return [];
  const worksheet = workbook.Sheets[sheetName];
  if (!worksheet || !worksheet["!ref"]) return [];

  const range = XLSX.utils.decode_range(worksheet["!ref"]);
  const rows: string[][] = [];
  const lost = new Set<string>();
  for (let r = range.s.r; r <= range.e.r; r += 1) {
    const row: string[] = [];
    for (let c = range.s.c; c <= range.e.c; c += 1) {
      const cell = worksheet[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined;
      if (!cell || cell.t === "z") {
        row.push("");
        continue;
      }
      if (isPrecisionLostNumericCell(cell)) {
        lost.add(`${rows.length}:${c - range.s.c}`);
        const rawText = typeof cell.w === "string" && SCIENTIFIC_NOTATION_RE.test(cell.w.trim())
          ? cell.w.trim()
          : cellText(cell.v);
        row.push(rawText);
        continue;
      }
      row.push(cellText(cell.v));
    }
    if (row.some((cell) => cell.length > 0)) {
      rows.push(row);
    }
  }
  if (lost.size > 0) precisionLostCellsByRows.set(rows, lost);
  return rows;
}

function assertHeaders(headerRow: string[] | undefined, expected: readonly string[]): string | null {
  if (!headerRow || headerRow.every((cell) => !cell)) {
    return "缺少表头行";
  }
  for (let i = 0; i < expected.length; i += 1) {
    if ((headerRow[i] ?? "").trim() !== expected[i]) {
      return `表头第 ${i + 1} 列应为「${expected[i]}」，实际为「${(headerRow[i] ?? "").trim() || "空"}」。官方表头要求：${expected.join(" / ")}；若你的文件使用同义表头，请在导入界面的列映射里人工确认后导入。`;
    }
  }
  return null;
}

/** 表头归一：去空白（含全角空格）与常见分隔符，便于同义表头匹配。 */
function normalizeHeader(value: string): string {
  return value.replace(/[\s　]/gu, "").replace(/[（(].*?[）)]/gu, "").trim();
}

/** 一类导入的字段规格：官方表头、同义表头、必填字段、字段文案。 */
export type ClaimsFieldSpec = {
  expected: readonly string[];
  aliases: Record<string, readonly string[]>;
  required: readonly string[];
  labels: Record<string, string>;
};

export const ROSTER_FIELD_SPEC: ClaimsFieldSpec = {
  expected: ROSTER_EXPECTED_HEADERS,
  aliases: ROSTER_FIELD_ALIASES,
  required: ROSTER_REQUIRED_FIELDS,
  labels: ROSTER_FIELD_LABELS,
};

export const LEDGER_FIELD_SPEC: ClaimsFieldSpec = {
  expected: LEDGER_EXPECTED_HEADERS,
  aliases: LEDGER_FIELD_ALIASES,
  required: LEDGER_REQUIRED_FIELDS,
  labels: LEDGER_FIELD_LABELS,
};

/** 字段要求说明文案：导入前把官方表头与必填项讲清楚（JJI-018）。 */
export function describeClaimsFieldSpec(spec: ClaimsFieldSpec): string {
  return Object.keys(spec.labels)
    .map((field) => `${spec.labels[field]}${spec.required.includes(field) ? "（必填）" : ""}`)
    .join(" / ");
}

/**
 * 按同义表头表给出建议映射。
 *
 * 只做「建议」：结果由用户在导入界面人工确认后才生效；
 * 无法判定的列留在 unmapped 里等人工选择。
 */
export function detectClaimsFieldMapping(
  headerRow: string[] | undefined,
  spec: ClaimsFieldSpec,
): ClaimsMappingDetection {
  const headers = headerRow ?? [];
  const sourceTargets: Array<string | null> = headers.map(() => null);
  const columns: Record<string, number> = {};
  const taken = new Set<string>();

  const aliasToField = new Map<string, string>();
  for (const [field, names] of Object.entries(spec.aliases)) {
    for (const name of names) aliasToField.set(normalizeHeader(name), field);
  }

  headers.forEach((raw, index) => {
    const header = normalizeHeader(raw);
    if (!header) return;
    const field = aliasToField.get(header);
    if (!field || taken.has(field)) return;
    taken.add(field);
    columns[field] = index;
    sourceTargets[index] = field;
  });

  const unmapped = headers
    .map((raw, index) => ({ index, header: raw.trim() }))
    .filter((item) => item.header && !sourceTargets[item.index]);
  const missing = spec.required.filter((field) => columns[field] === undefined);
  const exact = spec.expected.every((label, index) => (headers[index] ?? "").trim() === label)
    && headers.length === spec.expected.length;

  return { columns, sourceTargets, unmapped, missing, exact };
}

/** 映射解析结果：成功给出列下标，失败给出人可读的拒绝原因。 */
type ResolvedColumns =
  | { ok: true; indexes: Record<string, number>; width: number }
  | { ok: false; reason: string };

/**
 * 解析导入用的列下标。
 *
 * 有映射：按人工确认的映射取列，缺必填列则拒绝（值校验口径不变）。
 * 无映射：走严格表头校验，官方列名必须逐列一致。
 */
function resolveColumns(
  headerRow: string[] | undefined,
  spec: ClaimsFieldSpec,
  mapping?: ClaimsFieldMapping,
): ResolvedColumns {
  const width = Math.max(headerRow?.length ?? 0, spec.expected.length);
  if (mapping) {
    const indexes: Record<string, number> = {};
    for (const [field, index] of Object.entries(mapping.columns)) {
      if (!Number.isInteger(index) || index < 0 || index >= width) continue;
      indexes[field] = index;
    }
    const missing = spec.required.filter((field) => indexes[field] === undefined);
    if (missing.length) {
      return {
        ok: false,
        reason: `列映射缺少必填字段：${missing.map((field) => `「${spec.labels[field] ?? field}」`).join("、")}`,
      };
    }
    return { ok: true, indexes, width };
  }
  const headerIssue = assertHeaders(headerRow, spec.expected);
  if (headerIssue) return { ok: false, reason: headerIssue };
  const indexes: Record<string, number> = {};
  spec.expected.forEach((label, index) => {
    const field = Object.keys(spec.aliases).find((key) => spec.aliases[key][0] === label);
    if (field) indexes[field] = index;
  });
  return { ok: true, indexes, width };
}

function cellAt(cells: string[], indexes: Record<string, number>, field: string): string {
  const index = indexes[field];
  if (index === undefined) return "";
  return cells[index] ?? "";
}

function isBlankDataRow(cells: string[], width: number): boolean {
  for (let i = 0; i < width; i += 1) {
    if ((cells[i] ?? "").trim()) return false;
  }
  return true;
}

/**
 * 纯函数：校验名册行。`existingIdentityCodes` 为库内已有识别码（导入前快照）。
 * 文件内重复与库内冲突均拒绝并带行号。
 */
export function validateRosterRows(
  rows: string[][],
  existingIdentityCodes: ReadonlySet<string> = new Set(),
  mapping?: ClaimsFieldMapping,
): RosterValidateResult {
  if (!mapping) {
    const detected = detectClaimsFieldMapping(rows[0], ROSTER_FIELD_SPEC);
    if (detected.columns.subject_type === undefined && detected.missing.length === 0) {
      mapping = { columns: detected.columns };
    }
  }
  const resolved = resolveColumns(rows[0], ROSTER_FIELD_SPEC, mapping);
  if (!resolved.ok) {
    return {
      accepted: [],
      rejected: [{ rowNumber: 1, field: "header", reason: resolved.reason }],
    };
  }
  const indexes = resolved.indexes;

  const accepted: RosterValidateResult["accepted"] = [];
  const rejected: ClaimsImportRejectedRow[] = [];
  const seenInFile = new Set<string>();

  for (let index = 1; index < rows.length; index += 1) {
    const rowNumber = index + 1;
    const cells = rows[index] ?? [];
    if (isBlankDataRow(cells, resolved.width)) continue;

    const subjectRaw = cellAt(cells, indexes, "subject_type");
    const name = cellAt(cells, indexes, "name").trim();
    const identityCode = cellAt(cells, indexes, "identity_code").trim();
    const contactName = optionalText(cellAt(cells, indexes, "contact_name"));
    const contactChannel = optionalText(cellAt(cells, indexes, "contact_channel"));

    const subjectType = indexes.subject_type === undefined
      ? inferSubjectType(identityCode, name)
      : mapSubjectType(subjectRaw);
    if (!subjectType) {
      rejected.push({ rowNumber, field: "subject_type", reason: "主体类型须为「企业」或「个人」" });
      continue;
    }
    if (!name) {
      rejected.push({ rowNumber, field: "name", reason: "名称不能为空" });
      continue;
    }
    if (!identityCode) {
      rejected.push({ rowNumber, field: "identity_code", reason: "唯一识别码不能为空" });
      continue;
    }
    if (hasIdentityPrecisionLoss(rows, index, indexes.identity_code, identityCode)) {
      rejected.push({ rowNumber, field: "identity_code", reason: PRECISION_LOSS_REASON });
      continue;
    }
    if (seenInFile.has(identityCode)) {
      rejected.push({ rowNumber, field: "identity_code", reason: "唯一识别码在本文件名册内重复" });
      continue;
    }
    if (existingIdentityCodes.has(identityCode)) {
      rejected.push({ rowNumber, field: "identity_code", reason: "唯一识别码与名册已有行冲突" });
      continue;
    }
    if (subjectType === "enterprise" && !contactName) {
      rejected.push({ rowNumber, field: "contact_name", reason: "企业行必须填写对接联系人" });
      continue;
    }

    seenInFile.add(identityCode);
    accepted.push({
      rowNumber,
      record: {
        subject_type: subjectType,
        name,
        identity_code: identityCode,
        contact_name: contactName,
        contact_channel: contactChannel,
      },
    });
  }

  return { accepted, rejected };
}

/**
 * 纯函数：校验账面行。`rosterIdentityCodes` = 名册（库内 ∪ 本批已接受）识别码集合。
 */
export function validateLedgerRows(
  rows: string[][],
  rosterIdentityCodes: ReadonlySet<string>,
  mapping?: ClaimsFieldMapping,
): LedgerValidateResult {
  const resolved = resolveColumns(rows[0], LEDGER_FIELD_SPEC, mapping);
  if (!resolved.ok) {
    return {
      accepted: [],
      rejected: [{ rowNumber: 1, field: "header", reason: resolved.reason }],
    };
  }
  const indexes = resolved.indexes;

  const accepted: LedgerValidateResult["accepted"] = [];
  const rejected: ClaimsImportRejectedRow[] = [];

  for (let index = 1; index < rows.length; index += 1) {
    const rowNumber = index + 1;
    const cells = rows[index] ?? [];
    if (isBlankDataRow(cells, resolved.width)) continue;

    const identityCode = cellAt(cells, indexes, "identity_code").trim();
    const principalRaw = cellAt(cells, indexes, "principal");
    const interestRaw = cellAt(cells, indexes, "book_interest");
    const contractRef = optionalText(cellAt(cells, indexes, "contract_ref"));
    const note = optionalText(cellAt(cells, indexes, "note"));

    if (!identityCode) {
      rejected.push({ rowNumber, field: "identity_code", reason: "唯一识别码不能为空" });
      continue;
    }
    if (hasIdentityPrecisionLoss(rows, index, indexes.identity_code, identityCode)) {
      rejected.push({ rowNumber, field: "identity_code", reason: PRECISION_LOSS_REASON });
      continue;
    }
    if (!rosterIdentityCodes.has(identityCode)) {
      rejected.push({ rowNumber, field: "identity_code", reason: "唯一识别码不在名册中" });
      continue;
    }
    const principal = parseAmount(principalRaw);
    if (principal == null) {
      rejected.push({ rowNumber, field: "principal", reason: "本金须为非负数字" });
      continue;
    }
    if (principal < 0) {
      rejected.push({ rowNumber, field: "principal", reason: "本金不能为负数" });
      continue;
    }
    const bookInterest = parseAmount(interestRaw);
    if (bookInterest == null) {
      rejected.push({ rowNumber, field: "book_interest", reason: "账面利息须为非负数字" });
      continue;
    }
    if (bookInterest < 0) {
      rejected.push({ rowNumber, field: "book_interest", reason: "账面利息不能为负数" });
      continue;
    }

    accepted.push({
      rowNumber,
      record: {
        identity_code: identityCode,
        principal,
        book_interest: bookInterest,
        contract_ref: contractRef,
        note,
      },
    });
  }

  return { accepted, rejected };
}

export function parseRosterWorkbook(data: ArrayBuffer | Uint8Array): string[][] {
  return sheetRows(data, "名册");
}

export function parseLedgerWorkbook(data: ArrayBuffer | Uint8Array): string[][] {
  return sheetRows(data, "账面");
}

function randomKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export type ClaimsWorkbookRefs = {
  workbookId: RecordIdString;
  rosterSheetId: RecordIdString;
  ledgerSheetId: RecordIdString;
};

/**
 * 确保「债权对账」工作簿存在，且两张 sheet.table_name 分别指向 SCHEMAFULL 表。
 * 不 DEFINE SCHEMALESS 实体表（表已由 050 迁移创建）。
 */
export async function ensureClaimsWorkbook(
  conn: SurrealConn,
  generateKey: () => string = randomKey,
): Promise<ClaimsWorkbookRefs> {
  const existingSheets = await conn.query<{
    id: unknown;
    workbook: unknown;
    table_name: string;
  }>(
    `SELECT id, workbook, table_name FROM sheet WHERE table_name INSIDE [$roster, $ledger]`,
    { roster: CREDITOR_ROSTER_TABLE, ledger: ENTERPRISE_LEDGER_TABLE },
  );

  const rosterSheet = existingSheets.find((row) => row.table_name === CREDITOR_ROSTER_TABLE);
  const ledgerSheet = existingSheets.find((row) => row.table_name === ENTERPRISE_LEDGER_TABLE);

  if (rosterSheet && ledgerSheet) {
    const workbookId = String(rosterSheet.workbook);
    return {
      workbookId: workbookId as RecordIdString,
      rosterSheetId: String(rosterSheet.id) as RecordIdString,
      ledgerSheetId: String(ledgerSheet.id) as RecordIdString,
    };
  }

  const wbKey = generateKey();
  const workbookId = `workbook:${wbKey}` as RecordIdString;
  const rosterSheetId = (rosterSheet
    ? String(rosterSheet.id)
    : `sheet:${generateKey()}`) as RecordIdString;
  const ledgerSheetId = (ledgerSheet
    ? String(ledgerSheet.id)
    : `sheet:${generateKey()}`) as RecordIdString;

  const existingWorkbookId = rosterSheet
    ? String(rosterSheet.workbook)
    : ledgerSheet
      ? String(ledgerSheet.workbook)
      : null;

  // workbook / sheet id 来自受控 hex key，与 workbooks.ts 建簿同口径直接写入标识符。
  const wb = existingWorkbookId ?? workbookId;
  const statements: string[] = [];
  const bindings: Record<string, unknown> = {};

  if (!existingWorkbookId) {
    statements.push(
      `CREATE ${workbookId} CONTENT { name: $claimsWorkbookName, last_opened_sheet: ${rosterSheetId} };`,
    );
    bindings.claimsWorkbookName = CLAIMS_WORKBOOK_NAME;
  }
  if (!rosterSheet) {
    statements.push(
      `CREATE ${rosterSheetId} CONTENT { workbook: ${wb}, label: $rosterLabel, table_name: $rosterTable, column_defs: $rosterColumns };`,
    );
    bindings.rosterLabel = ROSTER_SHEET_LABEL;
    bindings.rosterTable = CREDITOR_ROSTER_TABLE;
    bindings.rosterColumns = ROSTER_COLUMN_DEFS.map(gridColumnToStoredDef);
  }
  if (!ledgerSheet) {
    statements.push(
      `CREATE ${ledgerSheetId} CONTENT { workbook: ${wb}, label: $ledgerLabel, table_name: $ledgerTable, column_defs: $ledgerColumns };`,
    );
    bindings.ledgerLabel = LEDGER_SHEET_LABEL;
    bindings.ledgerTable = ENTERPRISE_LEDGER_TABLE;
    bindings.ledgerColumns = LEDGER_COLUMN_DEFS.map(gridColumnToStoredDef);
  }

  if (statements.length) {
    await conn.query(
      `BEGIN TRANSACTION;\n${statements.join("\n")}\nCOMMIT TRANSACTION;`,
      bindings,
    );
  }

  return {
    workbookId: (existingWorkbookId ?? workbookId) as RecordIdString,
    rosterSheetId,
    ledgerSheetId,
  };
}

async function loadExistingIdentityCodes(conn: SurrealConn): Promise<Set<string>> {
  const rows = await conn.query<{ identity_code: string }>(
    `SELECT identity_code FROM type::table($tb)`,
    { tb: CREDITOR_ROSTER_TABLE },
  );
  return new Set(rows.map((row) => String(row.identity_code ?? "").trim()).filter(Boolean));
}

export async function importCreditorRoster(
  conn: SurrealConn,
  data: ArrayBuffer | Uint8Array,
  options: { generateKey?: () => string; mapping?: ClaimsFieldMapping } = {},
): Promise<ClaimsImportWriteResult> {
  const rows = parseRosterWorkbook(data);
  const existing = await loadExistingIdentityCodes(conn);
  const validated = validateRosterRows(rows, existing, options.mapping);

  for (const item of validated.accepted) {
    await conn.createRecord(
      CREDITOR_ROSTER_TABLE,
      omitNullishSurrealFields({
        subject_type: item.record.subject_type,
        name: item.record.name,
        identity_code: item.record.identity_code,
        contact_name: item.record.contact_name,
        contact_channel: item.record.contact_channel,
      }),
    );
  }

  const refs = await ensureClaimsWorkbook(conn, options.generateKey);
  return {
    importedCount: validated.accepted.length,
    rejected: validated.rejected,
    workbookId: refs.workbookId,
    rosterSheetId: refs.rosterSheetId,
    ledgerSheetId: refs.ledgerSheetId,
  };
}

export async function importEnterpriseLedger(
  conn: SurrealConn,
  data: ArrayBuffer | Uint8Array,
  options: { generateKey?: () => string; mapping?: ClaimsFieldMapping } = {},
): Promise<ClaimsImportWriteResult> {
  const rows = parseLedgerWorkbook(data);
  const rosterCodes = await loadExistingIdentityCodes(conn);
  const validated = validateLedgerRows(rows, rosterCodes, options.mapping);

  for (const item of validated.accepted) {
    await conn.createRecord(
      ENTERPRISE_LEDGER_TABLE,
      omitNullishSurrealFields({
        identity_code: item.record.identity_code,
        principal: item.record.principal,
        book_interest: item.record.book_interest,
        contract_ref: item.record.contract_ref,
        note: item.record.note,
      }),
    );
  }

  const refs = await ensureClaimsWorkbook(conn, options.generateKey);
  return {
    importedCount: validated.accepted.length,
    rejected: validated.rejected,
    workbookId: refs.workbookId,
    rosterSheetId: refs.rosterSheetId,
    ledgerSheetId: refs.ledgerSheetId,
  };
}

/** 测试与 UI 共用：把行号错误格式化成可读摘要。 */
export function formatClaimsImportSummary(result: Pick<ClaimsImportWriteResult, "importedCount" | "rejected">): string {
  if (result.rejected.length === 0) {
    return `成功导入 ${result.importedCount} 行`;
  }
  const samples = result.rejected
    .slice(0, 5)
    .map((row) => `第 ${row.rowNumber} 行（${row.field}）：${row.reason}`)
    .join("；");
  const more = result.rejected.length > 5 ? `等共 ${result.rejected.length} 处拒绝` : "";
  return `成功 ${result.importedCount} 行，拒绝 ${result.rejected.length} 行。${samples}${more ? `；${more}` : ""}`;
}

export function buildRosterXlsx(rows: Array<Array<string | number>>): ArrayBuffer {
  const sheet = XLSX.utils.aoa_to_sheet([
    [...ROSTER_EXPECTED_HEADERS],
    ...rows,
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, "名册");
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

export function buildLedgerXlsx(rows: Array<Array<string | number>>): ArrayBuffer {
  const sheet = XLSX.utils.aoa_to_sheet([
    [...LEDGER_EXPECTED_HEADERS],
    ...rows,
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, "账面");
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

/** 供 DataTableRuntime / 编辑器打开 sheet 时定位。 */
export function claimsSheetIdForTable(
  refs: ClaimsWorkbookRefs,
  tableName: string,
): RecordIdString | null {
  if (tableName === CREDITOR_ROSTER_TABLE) return refs.rosterSheetId;
  if (tableName === ENTERPRISE_LEDGER_TABLE) return refs.ledgerSheetId;
  return null;
}

export function toClaimsRecordId(id: string): ReturnType<typeof toRecordId> {
  return toRecordId(id);
}
