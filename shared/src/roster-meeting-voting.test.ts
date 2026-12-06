import { expect, test } from "bun:test";
import { Decimal } from "surrealdb";
import { describeVoterStanding, formatVoterStandingZh } from "./roster-meeting-voting";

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

test("清算区分有金额、零权重和按人数计权，可用已保存设置覆盖默认模式", () => {
  const zero = describeVoterStanding({ procedureType: "liquidation", votingWeight: 0, groupSummary: { secured: 1 } });
  expect(zero.threshold).toBe("ordinary");
  expect(formatVoterStandingZh(zero)).toContain("当前无表决权权重（如纯有财产担保或未计入普通表决权）");
  expect(zero.groupSummary).toEqual({});
  expect(formatVoterStandingZh(describeVoterStanding({ votingWeight: "0.125" }))).toContain("无财产担保债权表决权金额 0.125 元");
  expect(formatVoterStandingZh(describeVoterStanding({ procedureType: "liquidation", votingWeight: 1, hasWeightField: false }))).toContain("按人数计权（权重 1）");
  expect(describeVoterStanding({ procedureType: "reorganization", votingSettings: { threshold: "special" } }).threshold).toBe("special");
});
