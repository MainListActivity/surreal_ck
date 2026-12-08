import { expect, test } from "bun:test";
import { calculateClaimsDistribution, maskIdentityHint } from "@surreal-ck/shared/claims-distribution";
import { caseExecutionEn } from "./case-execution.en";
import { caseExecutionZh } from "./case-execution.zh";
import { caseMoney } from "./case-money";

test("案件分配词典只改变预览说明，保留金额、顺位、身份掩码和原文数据", () => {
  const input = {
    availableEstate: 200,
    securedCollateralValue: 40,
    bankruptcyCosts: 0,
    claims: [{ creditorName: "合成债权人", identityCode: "SYNTHETIC1234", confirmedAmount: 80, claimNature: "有财产担保债权" }],
  };
  const chinese = calculateClaimsDistribution(input);
  const english = calculateClaimsDistribution(input, caseExecutionEn.distribution.formatNotes(caseMoney("en").format));
  const usd = caseMoney("zh", "USD");
  const chineseUsd = calculateClaimsDistribution(input, caseExecutionZh.distribution.formatNotes(usd.format, usd.currency));
  expect(english.totals).toEqual(chinese.totals);
  expect(chineseUsd.totals).toEqual(chinese.totals);
  expect(chineseUsd.rows[0]?.note).toContain("USD");
  expect(chineseUsd.rows[0]?.note).not.toContain(" 元");
  expect(english.rows.map(({ note: _note, ...row }) => row)).toEqual(chinese.rows.map(({ note: _note, ...row }) => row));
  expect(chinese.rows[0]?.note).toContain("转入第三顺位");
  expect(english.rows[0]?.note).toContain("CNY");
  expect(english.rows[0]?.note).toContain("third-priority ordinary claims");
  expect(english.rows[0]?.creditor_name).toBe(input.claims[0]?.creditorName);
  expect(caseExecutionEn.distribution.identityHint(maskIdentityHint(input.claims[0]!.identityCode))).toBe("ID ending 1234");
  expect(caseExecutionZh.estate.bandRange("元")).toBe("分档区间（万元）");
  expect(caseMoney("en", "USD").label(caseExecutionEn.reorg.plannedAmount)).toBe("Planned repayment amount (USD)");
  expect(caseExecutionEn.distribution.proposedSupplementalName("a".repeat(160))).toHaveLength(160);
});
