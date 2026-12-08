import { describe, expect, test } from "bun:test";
import { caseMoney } from "./case-money";
import { claimLabels, publicScheduleStage } from "./claim-labels";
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
    expect(inactiveLinkText("en", { ok: true, tokenStatus: "revoked", message: "已作废" })).toContain("revoked");
    expect(claimLabels.en.progress[publicScheduleStage({ stage: "final", stageLabel: "已确认" })]).toBe("Confirmed");
    expect(publicScheduleStage({ stageLabel: "已确认" })).toBe("final");
  });
});
