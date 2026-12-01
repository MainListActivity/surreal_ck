import { describe, expect, test } from "bun:test";
import {
  buildResolutionAnnouncementDraft,
  detectApproveOptionKey,
  evaluateBankruptcyArticle64,
  resolveBasisOverride,
} from "./roster-polls";

describe("表决基数覆盖值", () => {
  test.each(["", "   ", null, undefined, -1, "-1", NaN, Infinity, "Infinity", "abc"])(
    "空值或无效值 %p 使用默认基数",
    (raw) => {
      expect(resolveBasisOverride(raw, 42.5)).toBe(42.5);
      expect(resolveBasisOverride(raw, 42.5, true)).toBe(42.5);
    },
  );

  test.each([2650000, "2650000", " 2650000 ", 0, "0"])(
    "接受非负有限数 %p",
    (raw) => {
      expect(resolveBasisOverride(raw, 42)).toBe(Number(raw));
    },
  );

  test.each([12.9, " 12.9 "])("按基数类型处理小数 %p", (raw) => {
    expect(resolveBasisOverride(raw, 42, true)).toBe(12);
    expect(resolveBasisOverride(raw, 42, false)).toBe(12.9);
  });
});

describe("破产法第 64 条双过半判定", () => {
  test("一般决议要求出席人数严格过半 (>50%) 且债权额 >= 50%", () => {
    // 人数刚好 50%（2/4）不通过，需严格 > 50%
    const halfCount = evaluateBankruptcyArticle64({
      threshold: "ordinary",
      approveCount: 2,
      approveWeight: 600,
      totalAttendees: 4,
      totalUnsecuredWeight: 1000,
    });
    expect(halfCount.countPassed).toBe(false);
    expect(halfCount.weightPassed).toBe(true);
    expect(halfCount.passed).toBe(false);
    expect(halfCount.countPercentText).toBe("50.00%");

    // 人数 3/4 (>50%) 且债权额刚好 50% (500/1000) 通过
    const passed = evaluateBankruptcyArticle64({
      threshold: "ordinary",
      approveCount: 3,
      approveWeight: 500,
      totalAttendees: 4,
      totalUnsecuredWeight: 1000,
    });
    expect(passed.countPassed).toBe(true);
    expect(passed.weightPassed).toBe(true);
    expect(passed.passed).toBe(true);
    expect(passed.weightPercentText).toBe("50.00%");

    // 债权额 499.99/1000 不通过
    const shortWeight = evaluateBankruptcyArticle64({
      threshold: "ordinary",
      approveCount: 3,
      approveWeight: 499.99,
      totalAttendees: 4,
      totalUnsecuredWeight: 1000,
    });
    expect(shortWeight.weightPassed).toBe(false);
    expect(shortWeight.passed).toBe(false);
  });

  test("重整计划/和解特别决议要求出席人数 > 50% 且债权额 >= 2/3", () => {
    const exactlyTwoThirds = evaluateBankruptcyArticle64({
      threshold: "special",
      approveCount: 2,
      approveWeight: 200,
      totalAttendees: 3,
      totalUnsecuredWeight: 300,
    });
    expect(exactlyTwoThirds.countPassed).toBe(true);
    expect(exactlyTwoThirds.weightPassed).toBe(true);
    expect(exactlyTwoThirds.passed).toBe(true);

    const belowTwoThirds = evaluateBankruptcyArticle64({
      threshold: "special",
      approveCount: 2,
      approveWeight: 199.99,
      totalAttendees: 3,
      totalUnsecuredWeight: 300,
    });
    expect(belowTwoThirds.weightPassed).toBe(false);
    expect(belowTwoThirds.passed).toBe(false);
  });

  test("基数为 0 时标记为待核定且不误判通过", () => {
    const missing = evaluateBankruptcyArticle64({
      threshold: "ordinary",
      approveCount: 1,
      approveWeight: 100,
      totalAttendees: 0,
      totalUnsecuredWeight: 0,
    });
    expect(missing.basisInsufficient).toBe(true);
    expect(missing.passed).toBe(false);
    expect(missing.countPercentText).toBe("—");
  });

  test("智能识别赞成/同意/通过选项，并排除不同意/反对", () => {
    expect(detectApproveOptionKey([
      { key: "no", label: "不同意" },
      { key: "yes", label: "同意" },
      { key: "abstain", label: "弃权" },
    ])).toBe("yes");
    expect(detectApproveOptionKey([
      { key: "reject", label: "反对" },
      { key: "approve", label: "赞成" },
    ])).toBe("approve");
    expect(detectApproveOptionKey([
      { key: "option_1", label: "选项甲" },
      { key: "option_2", label: "选项乙" },
    ])).toBe("option_1");
  });

  test("组装结构化会议决议公告 Markdown 草稿", () => {
    const evaluation = evaluateBankruptcyArticle64({
      threshold: "ordinary",
      approveCount: 3,
      approveWeight: 750,
      totalAttendees: 4,
      totalUnsecuredWeight: 1000,
    });
    const draft = buildResolutionAnnouncementDraft({
      meetingTitle: "第一次债权人会议",
      scheduledAt: "2026-12-01T02:00:00.000Z",
      totalAttendees: 4,
      totalUnsecuredWeight: 1000,
      polls: [{
        title: "核查债权表",
        threshold: "ordinary",
        approveOptionLabel: "赞成",
        results: [
          { key: "approve", label: "赞成", count: 3, weight: 750 },
          { key: "reject", label: "反对", count: 1, weight: 250 },
        ],
        evaluation,
      }],
    });
    expect(draft.category).toBe("resolution");
    expect(draft.title).toBe("第一次债权人会议会议决议公告");
    expect(draft.body_markdown).toContain("表决通过（符合法定双过半）");
    expect(draft.body_markdown).toContain("| 赞成 | 3 | 750 |");
    expect(draft.body_markdown).toContain("75.00%");
  });
});
