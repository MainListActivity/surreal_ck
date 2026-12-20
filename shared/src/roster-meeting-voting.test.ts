import { describe, expect, test } from "bun:test";
import { Decimal } from "surrealdb";
import {
  ballotExclusion,
  buildRosterMeetingVoting,
  computeCaseUnsecuredVotingWeight,
  describeVoterStanding,
  formatVoterStandingEn,
  formatVoterStandingZh,
  resolveRowCaseClaim,
  type RosterCaseClaimRecord,
  type RosterVotingPoll,
  type VoterStanding,
} from "./roster-meeting-voting";
import { buildResolutionAnnouncementDraft, fixed4ToNumber, SECURED_ONLY_INELIGIBLE_REASON } from "./roster-polls";

test("个人回执按事项和本户权重区分留存选择与有效票", () => {
  const secured: VoterStanding = { threshold: "special", basis: "secured_only", votingWeight: 0, groupSummary: {} };
  expect(ballotExclusion(secured, "other")).toBeUndefined();
  expect(ballotExclusion(secured, "conciliation_agreement")).toBe("secured_only");
  expect(ballotExclusion(secured, "distribution_plan")).toBe("secured_only");
  expect(ballotExclusion({ ...secured, basis: "unapproved" }, "other")).toBe("unapproved");
  expect(ballotExclusion({ ...secured, basis: "amount", votingWeight: 400 }, "other")).toBeUndefined();
  expect(ballotExclusion(describeVoterStanding({ employeeOnly: true, votingWeight: 400 }), "other")).toBe("no_weight");
  expect(ballotExclusion({ ...secured, threshold: "reorganization_grouped" })).toBe("no_group_shares");
  expect(ballotExclusion({ ...secured, threshold: "reorganization_grouped", groupSummary: { secured: 600 } })).toBeUndefined();
  expect(formatVoterStandingEn(secured)).toContain("Conciliation agreement / special resolution");
  expect(formatVoterStandingEn({ ...secured, basis: "amount", votingWeight: 400 })).toContain("Eligible unsecured voting weight: 400");
  expect(formatVoterStandingEn({ ...secured, basis: "amount", votingWeight: 400 })).not.toContain("CNY");
});

test("重整口径列明本户有效的各组份额及适用门槛", () => {
  const standing = describeVoterStanding({ procedureType: "reorganization", votingWeight: new Decimal("400000"),
    groupSummary: "有财产担保债权 800000；普通债权 400000；劳动债权 200；其他人信息 300" });
  expect(standing.votingWeight).toBe(400_000);
  expect(standing.groupSummary).toEqual({ secured: 800_000, ordinary: 400_000, employee: 200 });
  expect(standing.threshold).toBe("reorganization_grouped");
  expect(formatVoterStandingZh(standing)).toContain("有财产担保债权组 800,000 元；职工债权组 200 元；普通债权组 400,000 元");
  expect(formatVoterStandingZh(standing)).not.toContain("其他人信息");
  expect(formatVoterStandingZh(describeVoterStanding({ procedureType: "reorganization" }))).toContain("本户未登记有效分组表决权份额");
});

test("清算区分有金额、零权重和未核定口径，可用已保存设置覆盖默认模式", () => {
  const zero = describeVoterStanding({ procedureType: "liquidation", votingWeight: 0, groupSummary: { secured: 1 } });
  expect(zero.threshold).toBe("ordinary");
  expect(formatVoterStandingZh(zero)).toContain("当前无表决权权重（如纯有财产担保或未计入普通表决权）");
  expect(zero.groupSummary).toEqual({});
  expect(formatVoterStandingZh(describeVoterStanding({ votingWeight: "0.125" }))).toContain("无财产担保债权表决权金额 0.125 元");
  const unapproved = describeVoterStanding({ procedureType: "liquidation", votingWeight: 1, hasWeightField: false });
  expect(unapproved.basis).toBe("unapproved");
  expect(unapproved.votingWeight).toBe(0);
  expect(formatVoterStandingZh(unapproved)).toContain("第 59 条第 2 款");
  expect(formatVoterStandingZh({ threshold: "special", basis: "amount", votingWeight: 400, groupSummary: {}, usedTemporaryWeight: true }))
    .toContain("临时表决权");
  expect(formatVoterStandingEn({ threshold: "special", basis: "amount", votingWeight: 400, groupSummary: {}, usedTemporaryWeight: true }))
    .toContain("Temporary voting right");
  expect(describeVoterStanding({ procedureType: "reorganization", votingSettings: { threshold: "special" } }).threshold).toBe("special");
});

describe("案件核定无财产担保债权额计票（破产法第 64 条 / 第 59 条）", () => {
  const openedAt = "2026-12-06T02:00:00.000Z";

  test("单户核定无担保债权额计算：区分纯担保、放弃优先权担保、混合债权、法院临时核定与未核定", () => {
    const pureSecured = computeCaseUnsecuredVotingWeight({
      decision: {
        item_decisions: [{ nature: "secured", confirmed_principal: 500_000, waived_priority: false }],
      },
    });
    expect(pureSecured.approved).toBe(true);
    expect(pureSecured.securedOnly).toBe(true);
    expect(fixed4ToNumber(pureSecured.unsecuredWeight)).toBe(0);

    const waivedSecured = computeCaseUnsecuredVotingWeight({
      decision: {
        item_decisions: [{ nature: "secured", confirmed_principal: 300_000, waived_priority: true }],
      },
    });
    expect(waivedSecured.securedOnly).toBe(false);
    expect(fixed4ToNumber(waivedSecured.unsecuredWeight)).toBe(300_000);

    const mixed = computeCaseUnsecuredVotingWeight({
      decision: {
        item_decisions: [
          { nature: "secured", confirmed_principal: 800_000, waived_priority: false },
          { nature: "ordinary", confirmed_principal: 150_000, confirmed_interest: 25_000 },
          { nature: "subordinated", confirmed_penalty: 10_000 },
        ],
      },
    });
    expect(mixed.hasSecuredClaim).toBe(true);
    expect(mixed.securedOnly).toBe(false);
    expect(fixed4ToNumber(mixed.unsecuredWeight)).toBe(175_000);

    const temporary = computeCaseUnsecuredVotingWeight({
      decision: { temporary_voting_weight: 200_000 },
    });
    expect(temporary.approved).toBe(true);
    expect(temporary.usedTemporaryWeight).toBe(true);
    expect(fixed4ToNumber(temporary.unsecuredWeight)).toBe(200_000);

    const unapproved = computeCaseUnsecuredVotingWeight({ decision: null });
    expect(unapproved.approved).toBe(false);
    expect(unapproved.unsecuredWeight).toBe(0n);
  });

  test("名册无权重列但案件已核定：按案件核定无担保债权额计票，排除纯有财产担保债权人，边界恰好 1/2 通过", () => {
    const rows = [
      { id: "ent_roster:a", identity_code: "ID-A" }, // 普通 300,000（出席赞成）
      { id: "ent_roster:b", identity_code: "ID-B" }, // 普通 200,000（出席赞成）
      { id: "ent_roster:c", identity_code: "ID-C" }, // 普通 100,000（出席弃权）
      { id: "ent_roster:d", identity_code: "ID-D" }, // 普通 400,000（缺席）
      { id: "ent_roster:s", identity_code: "ID-S" }, // 纯有财产担保 900,000（出席投反对，不计入无担保表决权）
    ];
    const caseClaims: RosterCaseClaimRecord[] = [
      { identity_code: "id-a", decision: { item_decisions: [{ nature: "ordinary", confirmed_principal: 300_000 }] } },
      { identity_code: "id-b", decision: { item_decisions: [{ nature: "ordinary", confirmed_principal: 200_000 }] } },
      { identity_code: "id-c", decision: { item_decisions: [{ nature: "ordinary", confirmed_principal: 100_000 }] } },
      { identity_code: "id-d", decision: { item_decisions: [{ nature: "ordinary", confirmed_principal: 400_000 }] } },
      { identity_code: "id-s", decision: { item_decisions: [{ nature: "secured", confirmed_principal: 900_000, waived_priority: false }] } },
    ];
    const poll: RosterVotingPoll = {
      id: "poll:1",
      title: "表决破产财产分配方案",
      joinedSubjects: ["ent_roster:a", "ent_roster:b", "ent_roster:c", "ent_roster:s"],
      matterType: "distribution_plan",
      results: [
        { key: "approve", label: "赞成", count: 2, weight: 2 },
        { key: "reject", label: "反对", count: 1, weight: 1 },
        { key: "abstain", label: "弃权", count: 1, weight: 1 },
      ],
      ballots: [
        { subject: "ent_roster:a", option: "approve", name: "甲", weight: "1" },
        { subject: "ent_roster:b", option: "approve", name: "乙", weight: "1" },
        { subject: "ent_roster:c", option: "abstain", name: "丙", weight: "1" },
        { subject: "ent_roster:s", option: "reject", name: "担保债权人", weight: "1" },
      ],
    };

    const voting = buildRosterMeetingVoting(
      { rows, hasWeightField: false, caseClaims },
      [poll],
      "ordinary",
    );

    expect(voting.weightBasis).toBe("case_approved");
    expect(voting.securedOnlyCount).toBe(1);
    // 出席有表决权：a, b, c 共 3 人（d 缺席，s 纯担保不计入）；总无担保债权额：300k+200k+100k+400k = 1,000,000
    expect(voting.totalAttendees).toBe(3);
    expect(voting.eligibleTotalCount).toBe(4);
    expect(voting.absentEligibleCount).toBe(1);
    expect(voting.totalUnsecuredWeight).toBe(1_000_000);
    expect(voting.attendedUnsecuredWeight).toBe(600_000);
    expect(voting.absentUnsecuredWeight).toBe(400_000);

    const summary = voting.evaluations.get("poll:1");
    expect(summary?.threshold).toBe("ordinary");
    if (summary && summary.threshold !== "reorganization_grouped") {
      // 赞成 2/3 人 (> 50%)，赞成无担保债权额 500,000 / 1,000,000（恰好 1/2，满足 ≥ 50%）
      expect(summary.evaluation.approveCount).toBe(2);
      expect(summary.evaluation.approveWeight).toBe(500_000);
      expect(summary.evaluation.countPassed).toBe(true);
      expect(summary.evaluation.weightPassed).toBe(true);
      expect(summary.evaluation.passed).toBe(true);
      expect(summary.evaluation.abstainCount).toBe(1);
      expect(summary.evaluation.abstainWeight).toBe(100_000);
      // 纯担保债权人投的反对票不计入普通决议计票结果
      expect(summary.results).toEqual([
        { key: "approve", label: "赞成", count: 2, weight: 500_000 },
        { key: "reject", label: "反对", count: 0, weight: 0 },
        { key: "abstain", label: "弃权", count: 1, weight: 100_000 },
      ]);
    }
  });

  test("无核定债权额且无权重列时不再静默按人头 1 计票，显式标注法定待核定口径", () => {
    const voting = buildRosterMeetingVoting(
      {
        rows: [
          { id: "ent_roster:a", identity_code: "ID-A" },
          { id: "ent_roster:b", identity_code: "ID-B" },
        ],
        hasWeightField: false,
      },
      [{
        id: "poll:1",
        title: "审议报告",
        joinedSubjects: ["ent_roster:a", "ent_roster:b"],
        results: [{ key: "approve", label: "赞成", count: 1, weight: 1 }, { key: "reject", label: "反对", count: 1, weight: 1 }],
        ballots: [
          { subject: "ent_roster:a", option: "approve", name: "甲", weight: "1" },
          { subject: "ent_roster:b", option: "reject", name: "乙", weight: "1" },
        ],
      }],
      "ordinary",
    );
    expect(voting.weightBasis).toBe("unapproved_statutory");
    expect(voting.totalUnsecuredWeight).toBe(0);
    expect(voting.unapprovedCount).toBe(2);
    const summary = voting.evaluations.get("poll:1");
    expect(summary?.threshold).toBe("ordinary");
    if (summary && summary.threshold !== "reorganization_grouped") {
      expect(summary.evaluation.basisInsufficient).toBe(true);
      expect(summary.evaluation.passed).toBe(false);
      expect(summary.evaluation.summaryText).toContain("第 59 条第 2 款");
    }
  });

  test("无分项审定但含确认本金+确认利息（含 claim_items.fixed_interest 或未填申报利息）时计票与决议公告基数一致", () => {
    const voting = buildRosterMeetingVoting(
      {
        rows: [
          { id: "ent_roster:a", identity_code: "ENT-A" },
          { id: "ent_roster:b", identity_code: "ENT-B" },
        ],
        hasWeightField: false,
        caseClaims: [
          {
            identity_code: "ENT-A",
            // 生产复验场景：申报分项使用 fixed_interest（甚至未填 fixed_interest），未勾选逐笔审定，但审定确认了本金 100,000 + 利息 2,500
            claim_items: [{ nature: "ordinary", principal: 100_000, fixed_interest: 2_500 }],
            decision: { confirmed_principal: 100_000, confirmed_interest: 2_500, confirmed_penalty: 0 },
          },
          {
            identity_code: "ENT-B",
            // 申报分项仅有本金 80,000（利息由管理人核定补充 1,500），不应被申报本金截断
            claim_items: [{ nature: "ordinary", principal: 80_000 }],
            decision: { confirmed_principal: 80_000, confirmed_interest: 1_500, confirmed_penalty: 0 },
          },
        ],
      },
      [{
        id: "poll:interest",
        title: "审议财产管理方案",
        joinedSubjects: ["ent_roster:a", "ent_roster:b"],
        results: [
          { key: "approve", label: "同意", count: 1, weight: 1 },
          { key: "reject", label: "反对", count: 1, weight: 1 },
        ],
        ballots: [
          { subject: "ent_roster:a", option: "approve", name: "企业甲", weight: "1" },
          { subject: "ent_roster:b", option: "reject", name: "企业乙", weight: "1" },
        ],
      }],
      "ordinary",
    );

    expect(voting.weightBasis).toBe("case_approved");
    expect(voting.totalAttendees).toBe(2);
    expect(voting.totalUnsecuredWeight).toBe(184_000);
    expect(voting.attendedUnsecuredWeight).toBe(184_000);
    expect(voting.absentUnsecuredWeight).toBe(0);

    const summary = voting.evaluations.get("poll:interest")!;
    expect(summary.threshold).toBe("ordinary");
    if (summary.threshold !== "reorganization_grouped") {
      expect(summary.results).toEqual([
        { key: "approve", label: "同意", count: 1, weight: 102_500 },
        { key: "reject", label: "反对", count: 1, weight: 81_500 },
      ]);
      expect(summary.evaluation.approveWeight).toBe(102_500);
      expect(summary.evaluation.totalUnsecuredWeight).toBe(184_000);
      expect(summary.evaluation.weightPassed).toBe(true);
      expect(summary.evaluation.countPassed).toBe(false);
    }

    const notice = buildResolutionAnnouncementDraft({
      meetingTitle: "QA-会议-1206",
      scheduledAt: openedAt,
      totalAttendees: voting.totalAttendees,
      totalUnsecuredWeight: voting.totalUnsecuredWeight,
      eligibleTotalCount: voting.eligibleTotalCount,
      absentCount: voting.absentEligibleCount,
      attendedUnsecuredWeight: voting.attendedUnsecuredWeight,
      absentUnsecuredWeight: voting.absentUnsecuredWeight,
      securedOnlyCount: voting.securedOnlyCount,
      unapprovedCount: voting.unapprovedCount,
      weightBasis: voting.weightBasis,
      polls: [summary],
    });
    expect(notice.body_markdown).toContain("184,000 元");
    expect(notice.body_markdown).toContain("102,500");
    expect(notice.body_markdown).toContain("81,500");
  });

  test("存量表决默认按「其他」解释：仅有财产担保债权人计入人数基数、不计入无财产担保金额基数，公告写清双基数与存量默认标注", () => {
    const voting = buildRosterMeetingVoting(
      {
        rows: [
          { id: "ent_roster:a", identity_code: "ENT-A" },
          { id: "ent_roster:b", identity_code: "ENT-B" },
          { id: "ent_roster:secured", identity_code: "BANK-S" },
        ],
        hasWeightField: false,
        caseClaims: [
          {
            identity_code: "ENT-A",
            claim_items: [{ nature: "ordinary", principal: 100_000, fixed_interest: 2_500 }],
            decision: { confirmed_principal: 100_000, confirmed_interest: 2_500 },
          },
          {
            identity_code: "ENT-B",
            claim_items: [{ nature: "ordinary", principal: 80_000, fixed_interest: 1_500 }],
            decision: { confirmed_principal: 80_000, confirmed_interest: 1_500 },
          },
          {
            identity_code: "BANK-S",
            claim_items: [{ nature: "secured", principal: 500_000, fixed_interest: 20_000 }],
            decision: { confirmed_principal: 500_000, confirmed_interest: 20_000 },
          },
        ],
      },
      [{
        id: "poll:legacy-other",
        title: "通过管理人财产管理方案",
        joinedSubjects: ["ent_roster:a", "ent_roster:b", "ent_roster:secured"],
        // 存量表决无 matterType，按「其他」解释并标注
        results: [
          { key: "approve", label: "同意", count: 2, weight: 2 },
          { key: "reject", label: "反对", count: 1, weight: 1 },
        ],
        ballots: [
          { subject: "ent_roster:a", option: "approve", name: "企业甲", weight: "1" },
          { subject: "ent_roster:b", option: "reject", name: "企业乙", weight: "1" },
          { subject: "ent_roster:secured", option: "approve", name: "担保银行", weight: "1" },
        ],
      }],
      "ordinary",
    );

    expect(voting.securedOnlyCount).toBe(1);
    expect(voting.totalUnsecuredWeight).toBe(184_000);
    const summary = voting.evaluations.get("poll:legacy-other")!;
    if (summary.threshold !== "reorganization_grouped") {
      expect(summary.matterType).toBe("other");
      expect(summary.matterTypeIsLegacyDefault).toBe(true);
      expect(summary.evaluation.matterTypeLabel).toBe("其他（存量表决默认）");
      expect(summary.evaluation.eligibleTotalCount).toBe(3);
      expect(summary.evaluation.totalAttendees).toBe(3);
      expect(summary.evaluation.securedOnlyInHeadcountCount).toBe(1);
      // 人数：企业甲 + 担保银行 = 2/3 > 50%；金额：仅计企业甲无担保额 102,500 / 184,000 ≥ 50%，担保银行金额不计入
      expect(summary.results).toEqual([
        { key: "approve", label: "同意", count: 2, weight: 102_500 },
        { key: "reject", label: "反对", count: 1, weight: 81_500 },
      ]);
      expect(summary.evaluation.approveCount).toBe(2);
      expect(summary.evaluation.approveWeight).toBe(102_500);
      expect(summary.evaluation.passed).toBe(true);
    }

    const notice = buildResolutionAnnouncementDraft({
      meetingTitle: "QA-会议-1206",
      scheduledAt: openedAt,
      totalAttendees: voting.totalAttendees,
      totalUnsecuredWeight: voting.totalUnsecuredWeight,
      eligibleTotalCount: voting.eligibleTotalCount,
      absentCount: voting.absentEligibleCount,
      attendedUnsecuredWeight: voting.attendedUnsecuredWeight,
      absentUnsecuredWeight: voting.absentUnsecuredWeight,
      securedOnlyCount: voting.securedOnlyCount,
      unapprovedCount: voting.unapprovedCount,
      weightBasis: voting.weightBasis,
      polls: [summary],
    });
    expect(notice.body_markdown).toContain("其他（存量表决默认）");
    expect(notice.body_markdown).toContain("人数基数：出席且对本事项有表决权的债权人");
    expect(notice.body_markdown).toContain("金额基数：核定无财产担保债权总额");
    expect(notice.body_markdown).toContain("仅持有财产担保债权（未放弃优先受偿权）1 人");
    expect(notice.body_markdown).toContain("184,000 元");
    expect(notice.body_markdown).not.toContain("520,000");
  });

  test("三类事项（其他 / 和解协议 / 破产财产分配方案）× 有担保/普通/混合债权人双基数拆分", () => {
    // 4 位出席债权人：
    // 1. 普通债权人 A：无担保 100,000 元 → 投同意
    // 2. 混合债权人 M：有担保未放弃 300,000 元 + 普通 60,000 元 + 有担保放弃优先权 40,000 元（无担保计 100,000 元）→ 投同意
    // 3. 普通债权人 B：无担保 50,000 元 → 投反对
    // 4. 仅有财产担保债权人 S：有担保未放弃 500,000 元（无担保 0 元）→ 投反对
    // 无财产担保总额 = 100,000 + 100,000 + 50,000 = 250,000 元；赞成无担保额 = 200,000 元（80%，满足 ≥ 50% 及 ≥ 2/3）
    // - 其他事项（other）：人数基数 4 人（含 S），赞成 2/4 = 50%（未严格过半 → 不通过）
    // - 和解协议（conciliation_agreement）：依第 59 条第 3 款排除 S，人数基数 3 人（A/M/B），赞成 2/3 = 66.67% > 50% → 通过
    // - 破产财产分配方案（distribution_plan）：依第 59 条第 3 款排除 S，人数基数 3 人（A/M/B），赞成 2/3 = 66.67% > 50% → 通过
    const ballots = [
      { subject: "ent_roster:a", option: "approve", name: "普通甲", weight: "1" },
      { subject: "ent_roster:m", option: "approve", name: "混合丙", weight: "1" },
      { subject: "ent_roster:b", option: "reject", name: "普通乙", weight: "1" },
      { subject: "ent_roster:s", option: "reject", name: "纯担保丁", weight: "1" },
    ];
    const baseResults = [
      { key: "approve", label: "同意", count: 2, weight: 2 },
      { key: "reject", label: "反对", count: 2, weight: 2 },
    ];
    const voting = buildRosterMeetingVoting(
      {
        rows: [
          { id: "ent_roster:a", identity_code: "ORD-A" },
          { id: "ent_roster:m", identity_code: "MIX-M" },
          { id: "ent_roster:b", identity_code: "ORD-B" },
          { id: "ent_roster:s", identity_code: "SEC-S" },
        ],
        hasWeightField: false,
        caseClaims: [
          {
            identity_code: "ORD-A",
            decision: { item_decisions: [{ nature: "ordinary", confirmed_principal: 100_000 }] },
          },
          {
            identity_code: "MIX-M",
            decision: {
              item_decisions: [
                { nature: "secured", confirmed_principal: 300_000, waived_priority: false },
                { nature: "ordinary", confirmed_principal: 60_000 },
                { nature: "secured", confirmed_principal: 40_000, waived_priority: true },
              ],
            },
          },
          {
            identity_code: "ORD-B",
            decision: { item_decisions: [{ nature: "ordinary", confirmed_principal: 50_000 }] },
          },
          {
            identity_code: "SEC-S",
            decision: { item_decisions: [{ nature: "secured", confirmed_principal: 500_000, waived_priority: false }] },
          },
        ],
      },
      [
        { id: "poll:other", title: "审议债务人财产管理方案", matterType: "other", results: baseResults, ballots, joinedSubjects: [] },
        { id: "poll:conciliation", title: "表决和解协议草案", matterType: "conciliation_agreement", results: baseResults, ballots, joinedSubjects: [] },
        { id: "poll:distribution", title: "表决破产财产分配方案", matterType: "distribution_plan", results: baseResults, ballots, joinedSubjects: [] },
      ],
      "ordinary",
    );

    expect(voting.securedOnlyCount).toBe(1);
    expect(voting.totalUnsecuredWeight).toBe(250_000);

    const otherEval = voting.evaluations.get("poll:other")!;
    const conciliationEval = voting.evaluations.get("poll:conciliation")!;
    const distributionEval = voting.evaluations.get("poll:distribution")!;

    if (
      otherEval.threshold !== "reorganization_grouped"
      && conciliationEval.threshold !== "reorganization_grouped"
      && distributionEval.threshold !== "reorganization_grouped"
    ) {
      // 1. 其他事项：纯担保丁计入人数（2/4=50% 未严格过半 → 不通过），金额仅计无担保 200,000/250,000
      expect(otherEval.evaluation.matterType).toBe("other");
      expect(otherEval.evaluation.matterTypeIsLegacyDefault).toBe(false);
      expect(otherEval.evaluation.matterTypeLabel).toBe("其他");
      expect(otherEval.evaluation.eligibleTotalCount).toBe(4);
      expect(otherEval.evaluation.totalAttendees).toBe(4);
      expect(otherEval.evaluation.securedOnlyInHeadcountCount).toBe(1);
      expect(otherEval.evaluation.approveCount).toBe(2);
      expect(otherEval.evaluation.approveWeight).toBe(200_000);
      expect(otherEval.evaluation.countPassed).toBe(false);
      expect(otherEval.evaluation.weightPassed).toBe(true);
      expect(otherEval.evaluation.passed).toBe(false);
      expect(otherEval.results).toEqual([
        { key: "approve", label: "同意", count: 2, weight: 200_000 },
        { key: "reject", label: "反对", count: 2, weight: 50_000 },
      ]);

      // 2. 和解协议：纯担保丁不享有表决权（排除出人数与金额），混合丙保留无担保部分，人数 2/3 > 50%、金额 200,000/250,000 → 通过
      expect(conciliationEval.evaluation.matterType).toBe("conciliation_agreement");
      expect(conciliationEval.evaluation.matterTypeLabel).toBe("和解协议");
      expect(conciliationEval.evaluation.eligibleTotalCount).toBe(3);
      expect(conciliationEval.evaluation.totalAttendees).toBe(3);
      expect(conciliationEval.evaluation.securedOnlyInHeadcountCount).toBe(0);
      expect(conciliationEval.evaluation.approveCount).toBe(2);
      expect(conciliationEval.evaluation.approveWeight).toBe(200_000);
      expect(conciliationEval.evaluation.passed).toBe(true);
      expect(conciliationEval.results).toEqual([
        { key: "approve", label: "同意", count: 2, weight: 200_000 },
        { key: "reject", label: "反对", count: 1, weight: 50_000 },
      ]);

      // 3. 破产财产分配方案：纯担保丁不享有表决权，混合丙保留无担保部分，人数 2/3 > 50%、金额 200,000/250,000 → 通过
      expect(distributionEval.evaluation.matterType).toBe("distribution_plan");
      expect(distributionEval.evaluation.matterTypeLabel).toBe("破产财产分配方案");
      expect(distributionEval.evaluation.eligibleTotalCount).toBe(3);
      expect(distributionEval.evaluation.totalAttendees).toBe(3);
      expect(distributionEval.evaluation.securedOnlyInHeadcountCount).toBe(0);
      expect(distributionEval.evaluation.approveCount).toBe(2);
      expect(distributionEval.evaluation.approveWeight).toBe(200_000);
      expect(distributionEval.evaluation.passed).toBe(true);
      expect(distributionEval.results).toEqual([
        { key: "approve", label: "同意", count: 2, weight: 200_000 },
        { key: "reject", label: "反对", count: 1, weight: 50_000 },
      ]);
    }

    const notice = buildResolutionAnnouncementDraft({
      meetingTitle: "三类事项表决测试会议",
      scheduledAt: openedAt,
      totalAttendees: voting.totalAttendees,
      totalUnsecuredWeight: voting.totalUnsecuredWeight,
      eligibleTotalCount: voting.eligibleTotalCount,
      absentCount: voting.absentEligibleCount,
      attendedUnsecuredWeight: voting.attendedUnsecuredWeight,
      absentUnsecuredWeight: voting.absentUnsecuredWeight,
      securedOnlyCount: voting.securedOnlyCount,
      unapprovedCount: voting.unapprovedCount,
      weightBasis: voting.weightBasis,
      polls: [otherEval, conciliationEval, distributionEval],
    });
    expect(notice.body_markdown).toContain("表决事项类型**：其他");
    expect(notice.body_markdown).toContain("表决事项类型**：和解协议");
    expect(notice.body_markdown).toContain("表决事项类型**：破产财产分配方案");
    expect(notice.body_markdown).toContain("本议题应出席 4 人，有效出席 4 人，其中含仅有财产担保债权人 1 人，缺席 0 人");
    expect(notice.body_markdown).toContain("依第 59 条第 3 款排除未放弃优先受偿权的仅有财产担保债权人");
    expect(notice.body_markdown).not.toContain("500,000");
    expect(notice.body_markdown).not.toContain("300,000");
  });

  test("全体均为纯有财产担保债权人（无财产担保债权总额为 0）时不能通过并标记待核定", () => {
    const voting = buildRosterMeetingVoting(
      {
        rows: [{ id: "ent_roster:s1", identity_code: "S1" }],
        hasWeightField: false,
        caseClaims: [
          { identity_code: "S1", decision: { item_decisions: [{ nature: "secured", confirmed_principal: 500_000, waived_priority: false }] } },
        ],
      },
      [{
        id: "poll:1",
        title: "一般决议",
        joinedSubjects: ["ent_roster:s1"],
        results: [{ key: "approve", label: "赞成", count: 1, weight: 1 }],
        ballots: [{ subject: "ent_roster:s1", option: "approve", name: "担保人", weight: "1" }],
      }],
      "ordinary",
    );
    expect(voting.totalUnsecuredWeight).toBe(0);
    expect(voting.securedOnlyCount).toBe(1);
    const summary = voting.evaluations.get("poll:1");
    if (summary && summary.threshold !== "reorganization_grouped") {
      expect(summary.evaluation.basisInsufficient).toBe(true);
      expect(summary.evaluation.passed).toBe(false);
    }
  });

  test("人数基数与金额基数逐户明细列出名称、出席状态与计入金额，公告同步输出；和解/分配方案逐票标第 59 条第 3 款无表决权且权重 0 不计入合计", () => {
    const openedAt = "2026-12-06T09:00:00Z";
    const source = {
      hasWeightField: false,
      rows: [
        { id: "ent_roster:a", name: "企业甲", identity_code: "ID-A" },
        { id: "ent_roster:b", name: "企业乙", identity_code: "ID-B" },
        { id: "ent_roster:s", name: "担保银行", identity_code: "ID-S" },
      ],
      claimSubmissions: [
        {
          id: "claim_submission:a",
          roster_id: "ent_roster:a",
          identity_code: "ID-A",
          claim_items: [{ nature: "ordinary", principal: 100_000, fixed_interest: 2_500 }],
        },
        {
          id: "claim_submission:b",
          roster_id: "ent_roster:b",
          identity_code: "ID-B",
          claim_items: [{ nature: "ordinary", principal: 80_000, fixed_interest: 1_500 }],
        },
        {
          id: "claim_submission:s",
          roster_id: "ent_roster:s",
          identity_code: "ID-S",
          claim_items: [{ nature: "secured", principal: 500_000 }],
        },
      ],
      claimDecisions: [
        { submission_id: "claim_submission:a", version: 1, confirmed_principal: 100_000, confirmed_interest: 2_500 },
        { submission_id: "claim_submission:b", version: 1, confirmed_principal: 80_000, confirmed_interest: 1_500 },
        { submission_id: "claim_submission:s", version: 1, confirmed_principal: 500_000 },
      ],
    };
    // 企业乙缺席
    const joinedSubjects = ["ent_roster:a", "ent_roster:s"];
    const polls: RosterVotingPoll[] = [
      {
        id: "poll:other",
        joinedSubjects,
        title: "管理人报酬方案",
        matterType: "other",
        results: [
          { key: "approve", label: "赞成", count: 2, weight: 2 },
          { key: "oppose", label: "反对", count: 0, weight: 0 },
        ],
        ballots: [
          { subject: "ent_roster:a", option: "approve", name: "企业甲", weight: "1" },
          { subject: "ent_roster:s", option: "approve", name: "担保银行", weight: "1" },
        ],
      },
      {
        id: "poll:dist",
        joinedSubjects,
        title: "破产财产分配方案",
        matterType: "distribution_plan",
        results: [
          { key: "approve", label: "赞成", count: 2, weight: 2 },
          { key: "oppose", label: "反对", count: 0, weight: 0 },
        ],
        ballots: [
          { subject: "ent_roster:a", option: "approve", name: "企业甲", weight: "1" },
          { subject: "ent_roster:s", option: "approve", name: "担保银行", weight: "1" },
        ],
      },
      {
        id: "poll:conc",
        joinedSubjects,
        title: "和解协议草案",
        matterType: "conciliation_agreement",
        results: [
          { key: "approve", label: "赞成", count: 1, weight: 1 },
          { key: "oppose", label: "反对", count: 1, weight: 1 },
        ],
        ballots: [
          { subject: "ent_roster:a", option: "approve", name: "企业甲", weight: "1" },
          { subject: "ent_roster:s", option: "oppose", name: "担保银行", weight: "1" },
        ],
      },
    ];

    const voting = buildRosterMeetingVoting(source, polls, "ordinary");

    const otherEval = voting.evaluations.get("poll:other");
    expect(otherEval?.threshold).toBe("ordinary");
    if (otherEval && otherEval.threshold !== "reorganization_grouped") {
      expect(otherEval.evaluation.headcountBasisMembers).toEqual([
        { subject: "ent_roster:a", name: "企业甲", attended: true, unsecuredAmount: 102_500, securedOnly: false },
        { subject: "ent_roster:s", name: "担保银行", attended: true, unsecuredAmount: 0, securedOnly: true },
      ]);
      expect(otherEval.evaluation.amountBasisMembers).toEqual([
        { subject: "ent_roster:a", name: "企业甲", attended: true, unsecuredAmount: 102_500, securedOnly: false },
        { subject: "ent_roster:b", name: "企业乙", attended: false, unsecuredAmount: 81_500, securedOnly: false },
      ]);
      expect(otherEval.ballotAnnotations?.["ent_roster:s"]).toEqual({ counted: true, effectiveWeight: 0 });
    }

    const distEval = voting.evaluations.get("poll:dist");
    if (distEval && distEval.threshold !== "reorganization_grouped") {
      expect(distEval.evaluation.headcountBasisMembers).toEqual([
        { subject: "ent_roster:a", name: "企业甲", attended: true, unsecuredAmount: 102_500, securedOnly: false },
      ]);
      expect(distEval.evaluation.amountBasisMembers).toEqual([
        { subject: "ent_roster:a", name: "企业甲", attended: true, unsecuredAmount: 102_500, securedOnly: false },
        { subject: "ent_roster:b", name: "企业乙", attended: false, unsecuredAmount: 81_500, securedOnly: false },
      ]);
      // 担保银行在破产财产分配方案中标无表决权、权重 0，不计入任何选项合计
      expect(distEval.ballotAnnotations?.["ent_roster:s"]).toEqual({
        counted: false,
        effectiveWeight: 0,
        ineligibleReason: SECURED_ONLY_INELIGIBLE_REASON,
      });
      expect(distEval.results).toEqual([
        { key: "approve", label: "赞成", count: 1, weight: 102_500 },
        { key: "oppose", label: "反对", count: 0, weight: 0 },
      ]);
    }

    const concEval = voting.evaluations.get("poll:conc");
    if (concEval && concEval.threshold !== "reorganization_grouped") {
      expect(concEval.ballotAnnotations?.["ent_roster:s"]).toEqual({
        counted: false,
        effectiveWeight: 0,
        ineligibleReason: SECURED_ONLY_INELIGIBLE_REASON,
      });
      expect(concEval.results).toEqual([
        { key: "approve", label: "赞成", count: 1, weight: 102_500 },
        { key: "oppose", label: "反对", count: 0, weight: 0 },
      ]);
    }

    const notice = buildResolutionAnnouncementDraft({
      meetingTitle: "QA-会议-1206",
      scheduledAt: openedAt,
      totalAttendees: voting.totalAttendees,
      totalUnsecuredWeight: voting.totalUnsecuredWeight,
      eligibleTotalCount: voting.eligibleTotalCount,
      absentCount: voting.absentEligibleCount,
      attendedUnsecuredWeight: voting.attendedUnsecuredWeight,
      absentUnsecuredWeight: voting.absentUnsecuredWeight,
      securedOnlyCount: voting.securedOnlyCount,
      unapprovedCount: voting.unapprovedCount,
      weightBasis: voting.weightBasis,
      polls: [...voting.evaluations.values()],
    });
    expect(notice.body_markdown).toContain("人数基数明细（2 人）");
    expect(notice.body_markdown).toContain("企业甲（出席，计入金额 102,500 元）");
    expect(notice.body_markdown).toContain("担保银行（出席，仅有财产担保，计入金额 0 元）");
    expect(notice.body_markdown).toContain("金额基数明细（2 人）");
    expect(notice.body_markdown).toContain("企业乙（缺席，计入金额 81,500 元）");
  });

  test("参会页顶部按案件核定状态显示：已核定普通债权人不再提示未核定，仅有财产担保债权人提示部分事项无表决权", () => {
    const source = {
      hasWeightField: false,
      rows: [
        { id: "ent_roster:a", name: "企业甲", identity_code: "ID-A" },
        { id: "ent_roster:s", name: "担保银行", identity_code: "ID-S" },
        { id: "ent_roster:u", name: "待核定企业", identity_code: "ID-U" },
      ],
      claimSubmissions: [
        {
          id: "claim_submission:a",
          roster_id: "ent_roster:a",
          claim_items: [{ nature: "ordinary", principal: 100_000, fixed_interest: 2_500 }],
        },
        {
          id: "claim_submission:s",
          roster_id: "ent_roster:s",
          claim_items: [{ nature: "secured", principal: 500_000 }],
        },
        {
          id: "claim_submission:u",
          roster_id: "ent_roster:u",
          claim_items: [{ nature: "ordinary", principal: 50_000 }],
        },
      ],
      claimDecisions: [
        { submission_id: "claim_submission:a", version: 1, confirmed_principal: 100_000, confirmed_interest: 2_500 },
        { submission_id: "claim_submission:s", version: 1, confirmed_principal: 500_000 },
      ],
    };

    const ordinaryStanding = describeVoterStanding({
      procedureType: "liquidation",
      hasWeightField: false,
      caseClaim: resolveRowCaseClaim(source.rows[0]!, source),
    });
    expect(ordinaryStanding).toMatchObject({ basis: "amount", votingWeight: 102_500 });
    const ordinaryText = formatVoterStandingZh(ordinaryStanding);
    expect(ordinaryText).toContain("本户无财产担保债权表决权金额 102,500 元");
    expect(ordinaryText).not.toContain("未核定无财产担保债权额");

    const securedStanding = describeVoterStanding({
      procedureType: "liquidation",
      hasWeightField: false,
      caseClaim: resolveRowCaseClaim(source.rows[1]!, source),
    });
    expect(securedStanding).toMatchObject({ basis: "secured_only", votingWeight: 0 });
    const securedText = formatVoterStandingZh(securedStanding);
    expect(securedText).toContain("仅有财产担保债权，部分事项无表决权");
    expect(securedText).not.toContain("未核定无财产担保债权额");

    const unapprovedStanding = describeVoterStanding({
      procedureType: "liquidation",
      hasWeightField: false,
      caseClaim: resolveRowCaseClaim(source.rows[2]!, source),
    });
    expect(unapprovedStanding).toMatchObject({ basis: "unapproved", votingWeight: 0 });
    expect(formatVoterStandingZh(unapprovedStanding)).toContain("未核定无财产担保债权额");
  });
});
