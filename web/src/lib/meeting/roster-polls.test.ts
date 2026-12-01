import { expect, test } from "bun:test";
import { formatBeijingTime } from "@surreal-ck/shared/date-format";
import { buildRosterBallotsCsv, buildRosterStatementsCsv, canCastRosterBallot, type RosterPoll } from "./roster-polls";

test("截止时刻、结束会议和禁止改票都会阻止表决", () => {
  const deadline = "2026-11-26T00:00:00.000Z";
  const end = Date.parse(deadline);
  const poll: RosterPoll = { id: "poll:a", version: "1", title: "议题", deadline, options: [], allowChange: false };
  expect(canCastRosterBallot(poll, end - 1, false)).toBe(true);
  expect(canCastRosterBallot(poll, end, false)).toBe(false);
  expect(canCastRosterBallot(poll, end - 1, true)).toBe(false);
  expect(canCastRosterBallot({ ...poll, deadline: "" }, end - 1, false)).toBe(false);
  const voted = { ...poll, ballot: { option: "yes", at: deadline, receiptNo: "VOT-A91B0000312D" } };
  expect(canCastRosterBallot(voted, end - 1, false)).toBe(false);
  expect(canCastRosterBallot({ ...voted, allowChange: true }, end - 1, false)).toBe(true);
});

test("逐票明细保留权重精度、书面意见和北京时间，转义 CSV 公式与换行", () => {
  const at = "2026-11-26T16:05:03Z";
  expect(formatBeijingTime(at)).toBe("2026-11-27 00:05:03");
  const csv = buildRosterBallotsCsv([{
    name: "=示例", label: "不同意", option: "no", weight: "9007199254740993.01",
    note: '核对 "A,B"\n仍有异议', at, version: "a".repeat(64), revision: 2, receiptNo: "VOT-A91B0000312D",
  }]);
  expect(csv).toBe("\uFEFF姓名,选项,权重,书面意见,提交时间（北京时间）,议题版本,提交序号,回执编号\r\n"
    + `'=示例,不同意,9007199254740993.01,"核对 ""A,B""\n仍有异议",2026-11-27 00:05:03,${"a".repeat(64)},2,VOT-A91B0000312D\r\n`);
});

test("问答纪要 CSV 转义公式前缀并保留身份尾号与北京时间", () => {
  const csv = buildRosterStatementsCsv([{
    id: "roster_meeting_statement:1",
    kind: "question",
    attendee_name: "=张三",
    identity_hint: "尾号 4321",
    content: "异议说明\n第二行",
    created_at: "2026-11-26T16:05:03Z",
  }]);
  expect(csv).toBe(
    "\uFEFF类型,姓名,身份尾号,内容,提交时间（北京时间）\r\n"
    + '现场提问,\'=张三,尾号 4321,"异议说明\n第二行",2026-11-27 00:05:03\r\n',
  );
});
