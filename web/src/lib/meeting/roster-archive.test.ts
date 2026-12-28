import { expect, test } from "bun:test";
import { SECURED_ONLY_INELIGIBLE_REASON, describeDualVotingBases, evaluateBankruptcyArticle64 } from "@surreal-ck/shared/roster-polls";
import { meetingEn } from "../i18n/meeting.en";
import { meetingZh } from "../i18n/meeting.zh";
import { conflict, quotaConflict, transactionFixture } from "../write-conflict.fixture";
import type { SurrealConn } from "../surreal";
import {
  ARCHIVE_SHEET_SPECS, archivedEvaluations, archivedTallyNotices, archiveFields, buildRosterArchiveCsv, createMissingArchiveSheets, defaultRosterWeightField,
  isRosterArchiveSheet, localizeRosterArchive, printRosterArchive, readRosterArchive,
} from "./roster-archive";

test("一键绑定优先选择存在的预置权重列，其次选择名册表决权列", () => {
  const custom = { key: "unsecured_amount", label: "表决权数额", field_type: "decimal" };
  const conventional = { key: "voting_weight", field_type: "number" };
  const unrelated = { key: "sequence", field_type: "number" };
  expect(defaultRosterWeightField([unrelated, custom, conventional], custom.key)).toBe(custom.key);
  expect(defaultRosterWeightField([unrelated, custom, conventional], "deleted_field")).toBe(conventional.key);
  expect(defaultRosterWeightField([unrelated, custom])).toBe(custom.key);
  expect(defaultRosterWeightField([unrelated])).toBeUndefined();
});

test("归档仅选择包含所需字段和字段类型的目标表", () => {
  const sheet = {
    id: "sheet:a", label: "统计", table_name: "ent_votes",
    column_defs: Object.entries(archiveFields.vote).map(([key, field_type]) => ({ key, field_type })),
  };
  expect(isRosterArchiveSheet(sheet, "vote")).toBe(true);
  expect(isRosterArchiveSheet(sheet, "attendance")).toBe(false);
  expect(isRosterArchiveSheet({ ...sheet, column_defs: sheet.column_defs.filter(({ key }) => key !== "ballots") }, "vote")).toBe(false);
  expect(isRosterArchiveSheet({ ...sheet, column_defs: sheet.column_defs.map((field) =>
    field.key === "count" ? { ...field, field_type: "text" } : field) }, "vote")).toBe(false);
});

test("浏览器按数据表 ID 解析物理表，再分页读取本场会议的全部归档", async () => {
  const calls: { sql: string; bindings?: Record<string, unknown> }[] = [];
  const first = Array.from({ length: 500 }, (_, count) => ({ count }));
  const last = [{ count: 500, ballots: '[{"note":"保留意见"}]' }];
  const conn: Pick<SurrealConn, "query"> = {
    async query<T>(sql: string, bindings?: Record<string, unknown>): Promise<T[]> {
      calls.push({ sql, bindings });
      const result = calls.length === 1 ? [{ table_name: "ent_votes" }] : calls.length === 2 ? first : last;
      return result as T[];
    },
  };
  const table = await readRosterArchive(conn, "roster_meeting:⟨1m9fl⟩", "sheet:a", "vote");
  expect(String(calls[0]?.bindings?.sheet)).toBe("sheet:a");
  expect(calls.slice(1).map(({ bindings }) => bindings)).toEqual([
    { table: "ent_votes", meeting: "roster_meeting:⟨1m9fl⟩", bareMeeting: "roster_meeting:1m9fl", limit: 500, offset: 0 },
    { table: "ent_votes", meeting: "roster_meeting:⟨1m9fl⟩", bareMeeting: "roster_meeting:1m9fl", limit: 500, offset: 500 },
  ]);
  expect(calls[1]?.sql).toContain("WHERE meeting_id IN [$meeting, $bareMeeting] ORDER BY id");
  expect(table.rows).toHaveLength(501);
  const csv = buildRosterArchiveCsv(table);
  expect(csv).toStartWith("\uFEFFmeeting_id,poll_id,title,version,option,label,count,weight,ballots\r\n");
  expect(csv).toEndWith('500,,"[{""note"":""保留意见""}]"\r\n');
});

test("归档说明随导出列出并翻译，旧归档不加说明", () => {
  const row = { poll_id: "p", title: "方案", legal_result: JSON.stringify({ passed: true,
    tallyNotice: { kind: "snapshot_changed", tallyNoticeText: "计票按到期前快照，之后债权数据有变更", differences: [] } }) };
  expect([...archivedTallyNotices([row, { ...row, poll_id: "q", legal_result: "旧说明" }, { ...row, poll_id: "r", legal_result: "{}" }]).keys()]).toEqual(["p"]);
  const table = { label: "统计", fields: ["title", "legal_result"], rows: [row] };
  const english = localizeRosterArchive(table, "vote", "en", meetingEn);
  expect(english.notices).toEqual([`方案: ${meetingEn.tallyNotice.kinds.snapshot_changed}`]);
  expect(buildRosterArchiveCsv(english)).toContain(meetingEn.tallyNotice.kinds.snapshot_changed);
  expect(buildRosterArchiveCsv(english)).not.toContain("计票按到期前快照");
  expect(localizeRosterArchive({ ...table, rows: [{ ...row, legal_result: "{}" }] }, "vote", "en", meetingEn).notices).toBeUndefined();
});

test("归档判定按议题读取，历史自由文本不当作判定结果", () => {
  const stored = JSON.stringify({ threshold: "special", approveKey: "yes", results: [], evaluation: { passed: true } });
  expect([...archivedEvaluations([{ poll_id: "p", legal_result: stored }, { poll_id: "q", legal_result: "通过" }, { poll_id: "r" }]).keys()]).toEqual(["p"]);
});

test("归档 CSV 对公式型文本进行转义，保留数字和布尔值", () => {
  expect(buildRosterArchiveCsv({ label: "签到", fields: ["name", "attended", "duration_ms"], rows: [
    { name: " =1+1", attended: false, duration_ms: 0 },
  ] })).toBe("\uFEFFname,attended,duration_ms\r\n' =1+1,false,0\r\n");
});

test("英文归档导出翻译出席状态和第 59 条标注，不改动归档原始值", () => {
  const attendance = { label: "签到", fields: ["name", "attended"], rows: [
    { name: "企业甲", attended: true }, { name: "企业乙", attended: false },
  ] };
  expect(buildRosterArchiveCsv(localizeRosterArchive(attendance, "attendance", "en", meetingEn)))
    .toBe("\uFEFFname,attended\r\n企业甲,Attended\r\n企业乙,Absent\r\n");
  expect(localizeRosterArchive(attendance, "attendance", "zh", meetingZh)).toBe(attendance);

  const annotation = { counted: false, effectiveWeight: 0, ineligibleReason: SECURED_ONLY_INELIGIBLE_REASON };
  const rawLabel = `赞成（${SECURED_ONLY_INELIGIBLE_REASON}）`;
  const ballots = { label: "逐票明细", fields: ["option_label", "weight"], rows: [{ option_label: rawLabel, weight: 0 }] };
  expect(buildRosterArchiveCsv(localizeRosterArchive(ballots, "ballot", "en", meetingEn)))
    .toContain("赞成 (No voting rights (Art. 59(3)); not counted),0");
  expect(ballots.rows[0]?.option_label).toBe(rawLabel);

  const evaluation = { ...describeDualVotingBases("distribution_plan"), amountBasisMembers: [{ name: "企业乙", attended: false }] };
  const rawSummary = {
    legal_result: JSON.stringify({ evaluation, ballotAnnotations: { bank: annotation } }),
    ballots: JSON.stringify([{ votingStatus: annotation, revisions: [{ note: SECURED_ONLY_INELIGIBLE_REASON }] }]),
  };
  const summary = { label: "表决统计", fields: ["legal_result", "ballots"], rows: [rawSummary] };
  const [row] = localizeRosterArchive(summary, "vote", "en", meetingEn).rows;
  expect(row?.legal_result).toContain("Headcount basis: unsecured creditors who attended and are eligible to vote on this bankruptcy estate distribution plan.");
  expect(row?.legal_result).toContain("Claim amount basis: total verified unsecured claims");
  expect(row?.legal_result).toContain('"amountBasisMembers":[{"name":"企业乙","attended":false}]');
  expect(row?.legal_result).toContain("No voting rights (Art. 59(3)); not counted");
  expect(row?.ballots).toContain("No voting rights (Art. 59(3)); not counted");
  expect(row?.ballots).toContain(`"note":"${SECURED_ONLY_INELIGIBLE_REASON}"`);
  expect(summary.rows[0]?.legal_result).toContain(evaluation.headcountBasisText);
});

test("已绑定的旧表决统计表可从归档导出法定分组结果", async () => {
  const legalResult = '{"reorganizationGroups":{"status":"all_passed"}}';
  const conn: Pick<SurrealConn, "query"> = {
    async query<T>(sql: string): Promise<T[]> {
      return (sql.includes("SELECT table_name") ? [{ table_name: "ent_votes" }] : [{ legal_result: legalResult }]) as T[];
    },
  };
  const table = await readRosterArchive(conn, "roster_meeting:example", "sheet:votes", "vote");
  expect(table.fields.at(-1)).toBe("legal_result");
  expect(buildRosterArchiveCsv(table)).toContain('"{""reorganizationGroups"":{""status"":""all_passed""}}"');
});

test("三个归档打印标题随语言切换，且保留旧中文标题", () => {
  for (const [kind, zh, en] of [
    ["attendance", "会议签到", "Attendance"],
    ["vote", "表决统计", "Voting summary"],
    ["ballot", "逐票明细", "Archived ballot details"],
  ] as const) {
    const table = { label: zh, rows: [], fields: [] };
    const heading = { textContent: "" };
    const printed: string[] = [];
    const target = {
      document: {
        documentElement: { lang: "" }, title: "",
        createElement: (tag: string) => tag === "table" ? { createTHead: () => ({ insertRow() {} }), createTBody() {} } : heading,
        head: { append() {} }, body: { replaceChildren() {} },
      },
      focus() {},
      print() { printed.push(this.document.title); },
    };
    printRosterArchive(target as unknown as Window, "Example", localizeRosterArchive(table, kind, "en", meetingEn), "en");
    expect(target.document.title).toBe(`Example · ${en}`);
    expect(heading.textContent).toBe(`Example · ${en}`);
    printRosterArchive(target as unknown as Window, "Example", localizeRosterArchive(table, kind, "zh", meetingZh), "zh");
    expect(heading.textContent).toBe(`Example · ${zh}`);
    expect(printed).toEqual([`Example · ${en}`, `Example · ${zh}`]);
  }
});

test("英文归档翻译法定门槛和身份尾号，不改动原始数据", () => {
  const evaluation = evaluateBankruptcyArticle64({
    threshold: "special", matterType: "conciliation_agreement", approveCount: 1,
    totalAttendees: 1, approveWeight: 100, totalUnsecuredWeight: 200,
  });
  const legalResult = JSON.stringify({ threshold: "special", evaluation });
  const vote = { label: "表决统计", fields: ["legal_result"], rows: [{ legal_result: legalResult }] };
  const [row] = localizeRosterArchive(vote, "vote", "en", meetingEn).rows;
  expect(row?.legal_result).toContain("Headcount condition: 1/1");
  expect(row?.legal_result).toContain("statutory requirement: ≥ 2/3 (66.67%)) — Not met");
  expect(row?.legal_result).toContain("Conciliation agreement");
  expect(row?.legal_result).not.toMatch(/\p{Script=Han}/u);
  expect(localizeRosterArchive(vote, "vote", "zh", meetingZh)).toBe(vote);
  const ballot = { label: "逐票明细", fields: ["identity_hint"], rows: [{ identity_hint: "尾号 A012" }] };
  expect(buildRosterArchiveCsv(localizeRosterArchive(ballot, "ballot", "en", meetingEn))).toContain("Ending in A012");
  expect(buildRosterArchiveCsv(localizeRosterArchive(ballot, "ballot", "zh", meetingZh))).toContain("尾号 A012");
});

test("归档 CSV 转义名册中以全角公式字符开头的中文文本", () => {
  const names = ["＝合成债权人", "　＋合成债权人", "－合成债权人", "＠合成债权人", "合成债权人"];
  const csv = buildRosterArchiveCsv({ label: "签到", fields: ["name"], rows: names.map((name) => ({ name })) });
  expect(csv).toBe("\uFEFFname\r\n'＝合成债权人\r\n'　＋合成债权人\r\n'－合成债权人\r\n'＠合成债权人\r\n合成债权人\r\n");
});

test("逐票明细归档表识别支持 decimal/number 权重列并支持一键创建缺失表", async () => {
  const ballotSheet = {
    id: "sheet:ballot1",
    workbook: "workbook:w1",
    label: ARCHIVE_SHEET_SPECS.ballot.label,
    table_name: "ent_arch_b1",
    column_defs: ARCHIVE_SHEET_SPECS.ballot.columns.map((c) => ({ key: c.key, field_type: c.fieldType })),
  };
  expect(ARCHIVE_SHEET_SPECS.ballot.columns.map((c) => c.key)).toEqual([
    "meeting_id",
    "poll_id",
    "poll_title",
    "attendee_name",
    "identity_hint",
    "option_label",
    "weight",
    "voted_at",
    "is_final",
  ]);
  expect(Object.keys(archiveFields.ballot)).toEqual([
    "meeting_id",
    "poll_id",
    "poll_title",
    "attendee_name",
    "identity_hint",
    "option_label",
    "weight",
    "voted_at",
    "is_final",
  ]);
  expect(isRosterArchiveSheet(ballotSheet, "ballot")).toBe(true);
  expect(isRosterArchiveSheet({
    ...ballotSheet,
    column_defs: ballotSheet.column_defs.map((c) => c.key === "weight" ? { ...c, field_type: "number" } : c),
  }, "ballot")).toBe(true);
  expect(isRosterArchiveSheet({
    ...ballotSheet,
    column_defs: ballotSheet.column_defs.filter((c) => c.key !== "is_final"),
  }, "ballot")).toBe(false);

  const queries: string[] = [];
  const definitions: Array<Record<string, unknown> | undefined> = [];
  let seq = 0;
  const conn = transactionFixture((sql, bindings) => {
    queries.push(sql);
    if (sql.includes("record::exists")) return;
    definitions.push(bindings);
    return definitions.length === 1 ? quotaConflict() : undefined;
  });
  const result = await createMissingArchiveSheets(
    conn,
    "workbook:w1",
    [ballotSheet],
    "sheet:roster",
    { generateKey: () => `${++seq}abcdef000000000` },
  );
  expect(result.reusedCount).toBe(1);
  expect(result.createdCount).toBe(2);
  expect(result.ballotSheet).toBe("sheet:ballot1");
  expect(result.attendanceSheet).toBe("sheet:arch_1abcdef000000000");
  expect(result.voteSheet).toBe("sheet:arch_2abcdef000000000");
  expect(String(definitions[0]?.sheetId0)).toBe(result.attendanceSheet);
  expect(String(definitions[0]?.sheetId1)).toBe(result.voteSheet);
  expect(queries[1]).toContain("DEFINE TABLE IF NOT EXISTS mtg_arch_1abcdef000000000");
  expect(queries[1]).toBe(queries[2]);
  expect(definitions[0]).toBe(definitions[1]);
  expect(seq).toBe(2);
});

test("一键创建归档多维表命中套餐配额时给出友好中文提示", async () => {
  let writes = 0;
  const conn: Pick<SurrealConn, "query"> = {
    async query<T>(sql: string): Promise<T[]> {
      if (sql.includes("record::exists")) return [false] as unknown as T[];
      writes++;
      throw new Error("quota-sheets-exceeded");
    },
  };
  await expect(createMissingArchiveSheets(conn, "workbook:w1", [], "sheet:roster"))
    .rejects.toThrow("当前套餐的数据表数量已达上限");
  expect(writes).toBe(1);
});

test("归档建表持续事务冲突含首次三次后停止，业务层不二次包裹", async () => {
  let writes = 0;
  const cause = conflict();
  const conn = transactionFixture((sql) => {
    if (!sql.startsWith("BEGIN TRANSACTION")) return;
    writes++;
    return cause;
  });
  await expect(createMissingArchiveSheets(conn, "workbook:w1", [], "sheet:roster"))
    .rejects.toMatchObject({ cause });
  expect(writes).toBe(3);
});
