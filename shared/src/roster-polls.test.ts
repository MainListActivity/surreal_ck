import { describe, expect, test } from "bun:test";
import {
  buildResolutionAnnouncementDraft,
  calculateUnsecuredVotingBasis,
  detectApproveOptionKey,
  evaluateBankruptcyArticle64,
  evaluateReorganizationGroupedPoll,
  parseReorgGroupSummary,
  resolveBasisOverride,
  scaleFixed4,
  type ReorgVotingBallot,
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
  test("有效出席基数过滤零权重与未知主体，金额包括未出席的有权主体", () => {
    const weights = new Map([["a", scaleFixed4(0.1)], ["b", 0n], ["c", scaleFixed4(0.2)]]);
    expect(calculateUnsecuredVotingBasis(weights, new Set(["a", "b", "unknown"]))).toEqual({
      totalAttendees: 1, totalUnsecuredWeight: 0.3,
    });
  });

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

  test("和解特别决议要求出席人数 > 50% 且无担保债权额 >= 2/3", () => {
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
    expect(missing.weightBasis).toBe("unapproved_statutory");
    expect(missing.summaryText).toContain("第 59 条第 2 款");

    // 出席人数 > 0 但无财产担保债权总额为 0（如全为有财产担保债权人或未核定）同样不能通过
    const zeroUnsecured = evaluateBankruptcyArticle64({
      threshold: "ordinary",
      approveCount: 2,
      approveWeight: 0,
      totalAttendees: 2,
      totalUnsecuredWeight: 0,
      weightBasis: "case_approved",
    });
    expect(zeroUnsecured.basisInsufficient).toBe(true);
    expect(zeroUnsecured.weightPassed).toBe(false);
    expect(zeroUnsecured.passed).toBe(false);
    expect(zeroUnsecured.weightConditionText).toContain("无财产担保债权总额为 0");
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

  test("组装结构化会议决议公告 Markdown 草稿（展示人数与金额双条件、口径及缺席弃权说明）", () => {
    const evaluation = evaluateBankruptcyArticle64({
      threshold: "ordinary",
      approveCount: 3,
      approveWeight: 500,
      totalAttendees: 4,
      totalUnsecuredWeight: 1000,
      weightBasis: "case_approved",
      abstainCount: 1,
      abstainWeight: 250,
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
          { key: "approve", label: "赞成", count: 3, weight: 500 },
          { key: "abstain", label: "弃权", count: 1, weight: 250 },
        ],
        evaluation,
      }],
    });
    expect(draft.category).toBe("resolution");
    expect(draft.title).toBe("第一次债权人会议会议决议公告");
    expect(draft.body_markdown).toContain("表决通过（符合法定双过半）");
    expect(draft.body_markdown).toContain("人数条件：3/4 人（75.00%，法定须 > 50%）— 达标");
    expect(draft.body_markdown).toContain("金额条件：500 / 1,000 元（50.00%，法定须 ≥ 50%）— 达标");
    expect(draft.body_markdown).toContain("案件核定无财产担保债权额");
    expect(draft.body_markdown).toContain("缺席与弃权口径");
    expect(draft.body_markdown).toContain("弃权 1 人（代表无财产担保债权额 250 元）");
    expect(draft.body_markdown).toContain("| 赞成 | 3 | 500 |");
    expect(draft.body_markdown).toContain("75.00%");
    expect(draft.body_markdown).toContain("缺席有表决权债权人人数**：待核定");
  });

  test("决议公告展示应出席、出席、缺席人数及对应无财产担保债权额等完整计票基数", () => {
    const evaluation = evaluateBankruptcyArticle64({
      threshold: "ordinary",
      approveCount: 2,
      approveWeight: 500_000,
      totalAttendees: 3,
      totalUnsecuredWeight: 1_000_000,
      weightBasis: "case_approved",
      securedOnlyCount: 1,
      unapprovedCount: 2,
    });
    const draft = buildResolutionAnnouncementDraft({
      meetingTitle: "第一次债权人会议",
      scheduledAt: "2026-12-06T02:00:00.000Z",
      totalAttendees: 3,
      totalUnsecuredWeight: 1_000_000,
      eligibleTotalCount: 5,
      attendedUnsecuredWeight: 600_000,
      polls: [{
        title: "表决财产管理方案",
        threshold: "ordinary",
        approveOptionLabel: "赞成",
        results: [
          { key: "approve", label: "赞成", count: 2, weight: 500_000 },
          { key: "reject", label: "反对", count: 1, weight: 100_000 },
        ],
        evaluation,
      }],
    });
    expect(draft.body_markdown).toContain("**应出席有表决权债权人人数（名册基数）**：5 人");
    expect(draft.body_markdown).toContain("**有效出席有表决权债权人人数**：3 人（代表无财产担保债权额 600,000 元）");
    expect(draft.body_markdown).toContain("**缺席有表决权债权人人数**：2 人（代表无财产担保债权额 400,000 元，计入无财产担保债权总额分母）");
    expect(draft.body_markdown).toContain("**无财产担保债权总额（表决权总额）**：1,000,000 元");
    expect(draft.body_markdown).toContain("仅持有财产担保债权（未放弃优先受偿权）1 人");
    expect(draft.body_markdown).toContain("债权尚未核定且未经法院临时确定债权额 2 人");
  });
});

describe("破产重整计划分组表决", () => {
  test("解析名册多组摘要、英文键和 JSON，合并同组并忽略无效金额", () => {
    expect(parseReorgGroupSummary("有财产担保债权 800000.00；普通债权 400000.00")).toEqual({
      secured: 800_000, ordinary: 400_000,
    });
    expect(parseReorgGroupSummary("劳动债权：１，０００.５０００；职工债权组 0.0001\n税款组 30 元；普通债权 -25")).toEqual({
      employee: 1000.5001, tax: 30,
    });
    expect(parseReorgGroupSummary({ SECURED: 40, "担保债权组": "5", "small-ordinary": "10.25", equity: 0, "其他": 100 })).toEqual({
      secured: 45, small_ordinary: 10.25,
    });
    expect(parseReorgGroupSummary('{"税收债权":9,"出资人组":200,"ordinary":12,"员工":1}')).toEqual({
      tax: 9, equity: 200, ordinary: 12,
    });
    for (const input of [null, undefined, 1, [], "{坏数据", "普通债权 1,2；劳动债权 0", { employee: -1, tax: Infinity }]) {
      expect(parseReorgGroupSummary(input)).toEqual({});
    }
  });

  test("同一债权人分别计入担保组与普通组，按六组各自基数判定通过", () => {
    const ballots: ReorgVotingBallot[] = [
      { subject: "a", optionKey: "yes", reorgGroups: { secured: 800_000, ordinary: 400_000, equity: 200 } },
      { subject: "b", optionKey: "yes", reorgGroups: { employee: 80, tax: 40, small_ordinary: 30 } },
      { subject: "c", optionKey: "no", reorgGroups: { equity: 50 } },
    ];
    const result = evaluateReorganizationGroupedPoll(ballots, "yes", {
      secured: { totalAttendees: 1, totalMembers: 2, totalAmount: 1_200_000 },
      ordinary: { totalAttendees: 1, totalMembers: 1, totalAmount: 600_000 },
      employee: { totalAttendees: 1, totalAmount: 120 },
      tax: { totalAttendees: 1, totalAmount: 60 },
      small_ordinary: { totalAttendees: 1, totalAmount: 45 },
      equity: { totalAttendees: 4, totalAmount: 300 },
    });
    expect(result.status).toBe("all_passed");
    expect(result.summaryText).toContain("第 86 条");
    expect(result.summaryText).toContain("10 日内");
    expect(result.groups).toHaveLength(6);
    expect(result.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "secured", approveCount: 1, approveAmount: 800_000 }),
      expect.objectContaining({ key: "ordinary", approveCount: 1, approveAmount: 400_000 }),
      expect.objectContaining({ key: "equity", approveCount: 1, countPercentText: "25.00%", status: "passed" }),
    ]));
  });

  test("金额精确按四位小数比较，恰好半数人数和低于三分之二的金额均不过", () => {
    const result = evaluateReorganizationGroupedPoll([
      { subject: "a", optionKey: "yes", reorgGroups: { ordinary: 0.1, secured: 3, small_ordinary: 2.0001 } },
      { subject: "b", optionKey: "yes", reorgGroups: { ordinary: 0.2, small_ordinary: 0.0001 } },
    ], "yes", {
      ordinary: { totalAttendees: 3, totalAmount: 0.45 },
      secured: { totalAttendees: 2, totalAmount: 3 },
      small_ordinary: { totalAttendees: 2, totalAmount: 3.0004 },
    });
    expect(result.status).toBe("partial_failed");
    expect(result.groups.map(({ key, status }) => [key, status])).toEqual([
      ["secured", "failed"], ["ordinary", "passed"], ["small_ordinary", "failed"],
    ]);
    expect(result.summaryText).toContain("未通过：有财产担保债权组、小额普通债权组");
    expect(result.summaryText).toContain("第 87 条");
    expect(result.summaryText).toContain("第 88 条");
  });

  test("同一主体采用最后交付的最终选票，全部失败时提示第 88 条", () => {
    const result = evaluateReorganizationGroupedPoll([
      { subject: "a", optionKey: "yes", reorgGroups: { ordinary: 2, equity: 2 } },
      { subject: "a", optionKey: "no", reorgGroups: { ordinary: 2, equity: 2 } },
    ], "yes", {
      ordinary: { totalAttendees: 1, totalAmount: 3 },
      equity: { totalAttendees: 0, totalAmount: 3 },
    });
    expect(result.status).toBe("all_failed");
    expect(result.summaryText).toContain("第 88 条");
    expect(result.groups.map(({ approveCount }) => approveCount)).toEqual([0, 0]);
  });

  test("完全缺少基准、已投票组没有基准或基准小于有效选票时均待核定", () => {
    expect(evaluateReorganizationGroupedPoll([], "yes", {}).status).toBe("basis_insufficient");
    const ballots: ReorgVotingBallot[] = [{ subject: "a", optionKey: "yes", reorgGroups: { ordinary: 1, tax: 0 } }];
    for (const basis of [{}, { ordinary: { totalAttendees: 0, totalAmount: 1 } }, { ordinary: { totalAttendees: 1, totalAmount: 0.9 } }]) {
      const result = evaluateReorganizationGroupedPoll(ballots, "yes", basis);
      expect(result.status).toBe("basis_insufficient");
      expect(result.groups.map(({ key, status }) => [key, status])).toEqual([["ordinary", "basis_insufficient"]]);
    }
    expect(evaluateReorganizationGroupedPoll([
      { subject: "a", optionKey: "yes", reorgGroups: { equity: 2 } },
    ], "yes", { equity: { totalAttendees: 0, totalAmount: 3 } }).status).toBe("all_passed");
  });

  test("有债权额但无人出席的组未通过，未设立的组不计入判定", () => {
    expect(evaluateReorganizationGroupedPoll([], "yes", { tax: { totalAttendees: 0, totalAmount: 300 } })).toMatchObject({
      status: "all_failed", groups: [{ key: "tax", status: "failed", countPercentText: "—" }],
    });
  });

  test("决议草稿含各组人数、金额、判定和法条，公开文本仅含汇总", () => {
    const reorganizationGroups = evaluateReorganizationGroupedPoll([
      { subject: "ent_example:fictional", attendeeName: "合成参会人", optionKey: "yes", reorgGroups: { ordinary: 400, equity: 2 } },
    ], "yes", {
      ordinary: { totalAttendees: 1, totalMembers: 2, totalAmount: 600 },
      equity: { totalAttendees: 1, totalMembers: 3, totalAmount: 4 },
    });
    const draft = buildResolutionAnnouncementDraft({
      meetingTitle: "重整表决",
      scheduledAt: "2026-12-01T02:00:00.000Z",
      totalAttendees: 1,
      totalUnsecuredWeight: 600,
      polls: [{
        title: "重整计划草案", threshold: "reorganization_grouped", approveOptionLabel: "赞成",
        results: [], reorganizationGroups,
      }],
    });
    expect(draft.category).toBe("resolution");
    expect(draft.body_markdown).toContain("| 表决组 | 出席/缺席/总人数 | 赞成人数(%) | 赞成债权额/总额(%) | 本组判定 |");
    expect(draft.body_markdown).toContain("| 普通债权组 | 1/1/2 | 1（100.00%） | 400 / 600（66.67%） | 通过 |");
    expect(draft.body_markdown).toContain("| 出资人组 | 1/2/3 | 1（100.00%） | 2 / 4（50.00%） | 未通过 |");
    expect(draft.body_markdown).toContain("第 87 条");
    expect(draft.body_markdown).not.toMatch(/合成参会人|ent_example|核定无财产担保债权总额/);
  });
});
