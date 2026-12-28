import { claimsReviewEn } from "./claims-review.en";
import { claimsReviewZh } from "./claims-review.zh";
import { claimsInterestEn } from "./claims-interest.en";
import { describe, expect, test } from "bun:test";
import { caseMoney } from "./case-money";
import { claimLabels, localizedClaimIdentityHint, publicScheduleStage } from "./claim-labels";
import { claimsPortalErrorText, inactiveLinkText } from "./claims-portal-errors";
import { resolveClaimsPortalLocale } from "./claims-portal-locale";
import { claimsImportEn } from "./claims-import.en";
import { claimsImportZh } from "./claims-import.zh";
import { displayNameFor } from "./locale";
import { recordToTemplate } from "../workbook-templates";

describe("案件界面显示数据", () => {
  test("空台账保留源表名称，错误按界面语言显示", () => {
    expect(claimsImportEn.emptySheet("Sheet 1")).toBe("“Sheet 1” has no data rows yet.");
    expect(claimsImportZh.emptySheet("Sheet 1")).toBe("「Sheet 1」还没有数据行。");
  });

  test("模板有译名才采用，中文和历史模板沿用原值", () => {
    const original = { key: "bankruptcy-claims", label: "破产债权管理" };
    const old = recordToTemplate(original);
    const localized = recordToTemplate({
      ...original, label_en: "Bankruptcy claims management", description_en: "Track claim filings",
      default_name_en: "Bankruptcy claims register",
    });
    expect(displayNameFor("zh", localized.label, localized.labelEn)).toBe("破产债权管理");
    expect(displayNameFor("en", old.label, old.labelEn)).toBe("破产债权管理");
    expect(displayNameFor("en", localized.label, localized.labelEn)).toBe("Bankruptcy claims management");
    expect(displayNameFor("en", "原始名称", "  ")).toBe("原始名称");
    expect(localized.descriptionEn).toBe("Track claim filings");
    expect(localized.defaultNameEn).toBe("Bankruptcy claims register");
  });

  test("金额按案件配置币种格式化，旧数据沿用 CNY", () => {
    expect(caseMoney("en", "USD").label("Wages")).toBe("Wages (USD)");
    expect(caseMoney("en", "USD").format(1234.5)).toMatch(/^USD\s1,234\.50$/u);
    expect(caseMoney("zh", "EUR").label("工资")).toBe("工资（EUR）");
    expect(caseMoney("zh").label("工资")).toBe("工资（元）");
    expect(caseMoney("en", "bad-code").label("Wages")).toBe("Wages (CNY)");
    expect(caseMoney("en", "EUR").format(null)).toBe("—");
  });
});

describe("免登录债权人门户", () => {
  test("URL 优先，显式偏好与浏览器语言在登录前也可用", () => {
    expect(resolveClaimsPortalLocale("?lang=en", ["zh-CN"], "mp_lang=zh")).toBe("en");
    expect(resolveClaimsPortalLocale("?lang=zh-Hans", ["en-GB"])).toBe("zh");
    expect(resolveClaimsPortalLocale("?lang=fr", ["en-GB"])).toBe("en");
    expect(resolveClaimsPortalLocale("", ["fr-FR", "zh-CN", "en-US"])).toBe("zh");
    expect(resolveClaimsPortalLocale("", ["zh-CN"], "mp_lang=en")).toBe("en");
    expect(resolveClaimsPortalLocale("", [])).toBe("zh");
  });

  test("按稳定状态和错误码显示安全文案，兼容原有中文响应", () => {
    const error = { status: 401, code: "claims-session-invalid", message: "会话已失效，请重新打开链接" };
    expect(claimsPortalErrorText("zh", error)).toBe(error.message);
    expect(claimsPortalErrorText("en", error)).toContain("verification session has expired");
    expect(claimsPortalErrorText("en", { status: 500, message: "内部异常" })).toBe("Request failed (500). Try again.");
    expect(claimsPortalErrorText("en", { status: 429 })).toBe("Too many requests. Please try again later.");
    const paused = { ok: true, tokenStatus: "paused", message: "private" } as const;
    expect(inactiveLinkText("en", paused)).toContain("paused");
    expect(inactiveLinkText("zh", paused)).toBe("该填报已暂停，请联系管理人");
    expect(inactiveLinkText("en", { ok: true, tokenStatus: "revoked", message: "已作废" })).toContain("revoked");
    expect(claimLabels.en.progress[publicScheduleStage({ stage: "final", stageLabel: "已确认" })]).toBe("Confirmed");
    expect(publicScheduleStage({ stageLabel: "已确认" })).toBe("final");
  });
});

describe("英文案件办理的动态文案", () => {
  test("核对表和职工列表只显示脱敏尾号，中文仍使用原有标签", () => {
    expect(localizedClaimIdentityHint("en", "QA 1234 00AX")).toBe("ID ending in 00AX");
    expect(localizedClaimIdentityHint("zh", "QA 1234 00AX")).toBe("尾号 00AX");
    for (const code of ["1234", "X", null, undefined, "abc-***"]) {
      expect(localizedClaimIdentityHint("en", code)).toBeNull();
    }
  });

  test("导入保留原表头并按英文语序和单复数提示", () => {
    expect(claimsImportEn.column(1)).toBe("Column 1");
    expect(claimsImportEn.quote("借款人")).toBe("“借款人”");
    expect(claimsImportEn.unrecognizedColumns([{ index: 0, header: "原值" }])).toBe("Unrecognized columns: Column 1 “原值”");
    expect(claimsImportEn.missingFields(["Name", "Unique ID"])).toBe("Required fields missing: “Name”, “Unique ID”");
    expect(claimsImportEn.importSummary(1, 0)).toBe("Imported 1 row · 0 validation errors");
    expect(claimsImportEn.importSummary(2, 1)).toBe("Imported 2 rows · 1 validation error");
    expect(claimsImportZh.quote("姓名")).toBe("「姓名」");
    expect(claimsImportZh.importSummary(198, 2)).toBe("成功 198 行，拒绝 2 行。");
    expect(claimsImportZh.importSummary(2, 0)).toBe("成功导入 2 行");
    expect(claimsImportZh.partialHint).toContain("不要重复导入已成功的行");
    expect(claimsImportEn.partialHint).toContain("do not import the successful rows again");
    expect(claimsImportEn.separator).toBe(": ");
  });

  test("审查、导出行数和重算历史按界面语言组成完整语句", () => {
    expect(claimsReviewEn.comparisonHint(0)).toEndWith("(0).");
    expect(claimsReviewZh.comparisonHint(1)).toEndWith("（1）。");
    expect(claimsReviewEn.selectConfirmable(2)).toBe("Select all confirmable filings (2)");
    expect(claimsReviewEn.syncResult(1, "原表", 2, "Claims")).toBe("Synced to the workbook ledger: 1 creditor record (原表), 2 claim records (Claims).");
    expect(claimsReviewEn.advanced(1, "Accepted")).toBe("Moved 1 filing to “Accepted”");
    expect(claimsInterestEn.history(2)).toBe("Snapshot history (2)");
    expect(claimsInterestEn.filedRange("A", "B")).toBe("Filed interest period: A to B.");
  });
});
