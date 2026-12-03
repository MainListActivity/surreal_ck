import { describe, expect, test } from "bun:test";
import { canAmendClaim, claimCsvCell, claimObjectionReceiptNo, claimReceiptNo, formatClaimPortalTime, formatClaimPrioritySummary } from "./claims-portal";

test("门户时间以北京时间显示，跨日与零点格式固定", () => {
  expect(formatClaimPortalTime("2026-11-30T08:33:13Z")).toBe("2026-11-30 16:33:13");
  expect(formatClaimPortalTime("2026-11-30T16:00:00Z")).toBe("2026-12-01 00:00:00");
  expect(formatClaimPortalTime(null)).toBe("—");
});

test("已提交或待补正的申报在管理人最终确认前可更新", () => {
  expect(canAmendClaim("submitted", "decision_published")).toBe(true);
  expect(canAmendClaim("needs_info", null)).toBe(true);
  expect(canAmendClaim("submitted", "final")).toBe(false);
  expect(canAmendClaim("closed", null)).toBe(false);
  expect(canAmendClaim("draft", null)).toBe(false);
});

describe("claimCsvCell", () => {
  test.each(["=", "+", "-", "@", "＝", "＋", "－", "＠"])("转义公式前缀 %s 及其前导空白", (prefix) => {
    expect(claimCsvCell(`${prefix}1`)).toBe(`'${prefix}1`);
    expect(claimCsvCell(`  ${prefix}1`)).toBe(`'  ${prefix}1`);
    expect(claimCsvCell(` \t${prefix}1`)).toBe(`' \t${prefix}1`);
    expect(claimCsvCell(` \n${prefix}1`)).toBe(`"' \n${prefix}1"`);
    expect(claimCsvCell(`\uFEFF${prefix}1`)).toBe(`'\uFEFF${prefix}1`);
  });

  test("转义开头的制表符、换行符和回车符", () => {
    expect(claimCsvCell("\t债权人")).toBe("'\t债权人");
    expect(claimCsvCell("\n债权人")).toBe('"\'\n债权人"');
    expect(claimCsvCell("\r债权人")).toBe('"\'\r债权人"');
  });

  test("保留正常文本、数值与空单元格", () => {
    expect(claimCsvCell(" 债权人-甲")).toBe(" 债权人-甲");
    expect(claimCsvCell("00123")).toBe("00123");
    expect(claimCsvCell(123.5)).toBe("123.5");
    expect(claimCsvCell(-123.5)).toBe("-123.5");
    expect(claimCsvCell(0)).toBe("0");
    expect(claimCsvCell("")).toBe("");
    expect(claimCsvCell(null)).toBe("");
    expect(claimCsvCell(undefined)).toBe("");
  });

  test("公式前缀转义与 CSV 引号、逗号及换行转义同时生效", () => {
    expect(claimCsvCell('名称,"备注"\r\n补充')).toBe('"名称,""备注""\r\n补充"');
    expect(claimCsvCell('＝"备注",\r\n补充')).toBe('"\'＝""备注"",\r\n补充"');
  });
});

test("回执显示兼容带尖括号的历史记录 ID，公开行仅显示尾号", () => {
  expect(claimReceiptNo("claim_submission:⟨abc123⟩")).toBe("CLM-abc123");
  expect(claimReceiptNo("claim_submission:abc123")).toBe("CLM-abc123");
  expect(claimReceiptNo("claim_submission:⟨abc123⟩", true)).toBe("CLM-****c123");
  expect(claimReceiptNo("claim_submission:⟨⟩")).toBeNull();
});

test("formatClaimPrioritySummary 合并展示担保物标签与优先权主张", () => {
  expect(formatClaimPrioritySummary({ collateral_tag: "plant-3", priority_claim: null })).toBe("担保物：plant-3");
  expect(formatClaimPrioritySummary({ collateral_tag: " plant-3 ", priority_claim: "厂房抵押权" })).toBe("担保物：plant-3；厂房抵押权");
  expect(formatClaimPrioritySummary({ priority_claim: "建设工程价款优先权" })).toBe("建设工程价款优先权");
  expect(formatClaimPrioritySummary({ collateral_tag: "  ", priority_claim: " " })).toBe("—");
});

test("OBJ 回执号同时兼容原始标识和带表名与尖括号的 ID", () => {
  expect(claimObjectionReceiptNo("claim_objection:⟨ob-001⟩")).toBe("OBJ-ob-001");
  expect(claimObjectionReceiptNo("claim_objection:ob001")).toBe("OBJ-ob001");
  expect(claimObjectionReceiptNo("ob-001")).toBe("OBJ-ob-001");
});
