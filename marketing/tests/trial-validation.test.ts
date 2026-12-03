import { describe, expect, test } from "bun:test";
import { TRIAL_MESSAGES, summarizeTrialErrors, validateTrialDraft } from "../src/scripts/trial-validation";

const complete = { organization: "某律师事务所", name: "张三", contact: "zhang@example.com", scenes: ["破产债权管理"] };

describe("申请试用中文校验", () => {
  test("空表单逐项给出中文提示并按表单顺序汇总缺失字段", () => {
    const errors = validateTrialDraft({ organization: " ", name: "", contact: "", scenes: [] });
    expect(errors).toEqual({
      organization: "请填写机构名称。",
      name: "请填写联系人。",
      contact: "请填写联系方式（电话或邮箱）。",
      scenes: "请至少选择一种使用场景。",
    });
    expect(summarizeTrialErrors(errors)).toBe("请补全以下信息：机构名称、联系人、联系方式、使用场景。");
    expect(JSON.stringify(errors)).not.toContain("Please");
  });

  test("只指出实际缺失的字段", () => {
    const errors = validateTrialDraft({ ...complete, name: "", scenes: [] });
    expect(Object.keys(errors)).toEqual(["name", "scenes"]);
    expect(summarizeTrialErrors(errors)).toBe("请补全以下信息：联系人、使用场景。");
  });

  test("联系方式去除空白后至少 3 个字符，与服务端规则一致", () => {
    expect(validateTrialDraft({ ...complete, contact: " ab " }).contact).toBe("联系方式至少需要 3 个字符。");
    expect(validateTrialDraft({ ...complete, contact: "abc" }).contact).toBeUndefined();
  });

  test("完整表单无错误", () => {
    const errors = validateTrialDraft(complete);
    expect(errors).toEqual({});
    expect(summarizeTrialErrors(errors)).toBe("");
  });
});

describe("早期体验英文校验", () => {
  test("英文页面给出英文提示与汇总", () => {
    const errors = validateTrialDraft({ organization: "", name: "Ann", contact: "ab", scenes: [] }, TRIAL_MESSAGES.en);
    expect(errors).toEqual({
      organization: "Please enter your organization's name.",
      contact: "Contact details must be at least 3 characters.",
      scenes: "Please choose at least one use case.",
    });
    expect(summarizeTrialErrors(errors, TRIAL_MESSAGES.en)).toBe("Please complete: Organization, Email or phone, Use cases.");
  });
});
