import { expect, test } from "bun:test";
import { DateTime, QueryError, RecordId, ServerError } from "surrealdb";
import type { RosterQuery } from "./roster-gateway";
import { castVote, publishPoll } from "./roster-votes";

const meeting = { id: new RecordId("roster_meeting", "fixture") };
const pass = { id: new RecordId("roster_meeting_pass", "fixture"), roster_row: new RecordId("roster", "fixture"), lease_generation: 1 };
const poll = {
  meeting: meeting.id, title: "议题", deadline: new DateTime("2035-01-01T00:00:00Z"), version: "fixture-version",
  options: [{ key: "yes", label: "同意" }, { key: "no", label: "不同意" }],
  allow_change: true,
};
const pollId = new RecordId("roster_meeting_poll", "6b0656e7-0e17-494b-a338-3a640fd905e4");

function quotaError(code: string, retryable: boolean) {
  return new ServerError({ kind: "Quota", message: "Native quota rejected the transaction", details: { code, retryable, details: {} } });
}

function votingDb(fail: (attempt: number) => Error | undefined) {
  const writes: Record<string, unknown>[] = [];
  const db: RosterQuery = { async query(sql, params = {}) {
    if (sql.includes("BEGIN TRANSACTION")) {
      writes.push(params);
      const error = fail(writes.length);
      if (error) throw error;
      return [];
    }
    if (sql.includes("SELECT * FROM $ballot")) {
      return [[{ id: params.ballot, choice: "yes", at: poll.deadline }]];
    }
    return [[{ ...poll, id: params.id }]];
  } };
  return { db, writes };
}

const submit = (db: RosterQuery) => castVote(db, meeting, pass, "示例", String(pollId), { option: "yes" });
const publish = (db: RosterQuery) => publishPoll(db, meeting, {
  title: poll.title, deadline: poll.deadline.toString(), options: poll.options, allowChange: true,
});

test.each([
  quotaError("quota_conflict", true),
  quotaError("quota_policy_changed", true),
  new QueryError({ message: "conflict", details: { kind: "TransactionConflict" } }),
  new QueryError({ message: "cancelled", details: { kind: "Cancelled" } }),
  new Error("Cannot COMMIT: The transaction has been cancelled"),
])("投票与发议题在原子冲突后重试，并复用首次事务的写入标识", async (error) => {
  for (const run of [submit, publish]) {
    const { db, writes } = votingDb((attempt) => attempt === 1 ? error : undefined);
    await run(db);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
  }
});

test.each([
  ["quota_exceeded", 409, "表决记录配额不足，请联系会议管理人"],
  ["quota_ledger_unavailable", 503, "表决配额暂不可用，请稍后重试"],
  ["quota_ledger_rebuilding", 503, "表决配额暂不可用，请稍后重试"],
] as const)("投票与发议题将 %s 映射为中文错误", async (code, status, message) => {
  for (const run of [submit, publish]) {
    const { db, writes } = votingDb(() => quotaError(code, false));
    await expect(run(db)).rejects.toMatchObject({ status, message });
    expect(writes).toHaveLength(1);
  }
});

test("投票与发议题的原生配额冲突持续到重试耗尽时返回 409", async () => {
  for (const run of [submit, publish]) {
    const { db, writes } = votingDb(() => quotaError("quota_conflict", true));
    await expect(run(db)).rejects.toMatchObject({ status: 409, message: "表决繁忙，请稍后重试（不会重复计票）" });
    expect(writes.length).toBeGreaterThan(1);
  }
});
