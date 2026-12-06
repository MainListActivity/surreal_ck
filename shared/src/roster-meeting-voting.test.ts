import { describe, expect, test } from "bun:test";
import { Decimal } from "surrealdb";
import {
  buildRosterMeetingVoting,
  computeCaseUnsecuredVotingWeight,
  describeVoterStanding,
  formatVoterStandingZh,
  type RosterCaseClaimRecord,
  type RosterVotingPoll,
} from "./roster-meeting-voting";
import { fixed4ToNumber } from "./roster-polls";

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
      title: "审议财产管理方案",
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
      [
        { row_id: "ent_roster:a", status: "active", opened_at: openedAt },
        { row_id: "ent_roster:b", status: "active", opened_at: openedAt },
        { row_id: "ent_roster:c", status: "active", opened_at: openedAt },
        { row_id: "ent_roster:s", status: "active", opened_at: openedAt },
      ],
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
      [
        { row_id: "ent_roster:a", status: "active", opened_at: openedAt },
        { row_id: "ent_roster:b", status: "active", opened_at: openedAt },
      ],
      [{
        id: "poll:1",
        title: "审议报告",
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

  test("全体均为纯有财产担保债权人（无财产担保债权总额为 0）时不能通过并标记待核定", () => {
    const voting = buildRosterMeetingVoting(
      {
        rows: [{ id: "ent_roster:s1", identity_code: "S1" }],
        hasWeightField: false,
        caseClaims: [
          { identity_code: "S1", decision: { item_decisions: [{ nature: "secured", confirmed_principal: 500_000, waived_priority: false }] } },
        ],
      },
      [{ row_id: "ent_roster:s1", status: "active", opened_at: openedAt }],
      [{
        id: "poll:1",
        title: "一般决议",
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
});
