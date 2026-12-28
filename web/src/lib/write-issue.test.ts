import { expect, test } from "bun:test";
import { CallTerminatedError, ServerError } from "surrealdb";
import { issueFromCapacity, issueFromRuntime, issueFromWriteCause, writeIssueText } from "./write-issue";

function quota(resource = "record") {
  return Object.assign(new Error("ent_private:abc injected internal text"), {
    kind: "Quota",
    details: {
      code: "quota_exceeded", retryable: false, details: {
        violations: [{
          resource, table: "ent_private", rule_ids: ["role-secret"],
          limit: 5_000, current: 5_000, delta: 1, projected: 5_001, over_by: 1,
        }],
      },
    },
  });
}

test("native quota envelope and preflight use actionable capacity without raw names or ids", () => {
  const admin = issueFromWriteCause(quota(), "data", { kind: "workspace_admin" });
  expect(admin).toEqual({ code: "record-limit", limit: 5_000 });
  const preflight = issueFromCapacity([{
    resource: "record", label: "ent_private:abc", limit: 5_000, used: 0, needed: 5_001, remaining: 5_000,
  }]);
  expect(preflight).toEqual(admin);
  const text = writeIssueText(admin, "zh");
  expect(text).toContain("单表 5,000 行上限");
  expect(text).toContain("请删除旧数据");
  expect(text).not.toMatch(/ent_private|role-secret|abc|internal/);
  const participant = issueFromWriteCause(quota(), "data", { kind: "participant", operated_table: "ent_private" });
  expect(participant).toEqual({ code: "record-limit" });
  expect(writeIssueText(participant, "zh")).not.toContain("5,000");
  expect(issueFromWriteCause(quota(), "data", { kind: "participant", operated_table: "different" })).toEqual({ code: "quota-limit" });
});

test("fixed source classes include DDL permission, record permission, schema, conflict and disconnect", () => {
  const cases = [
    [new ServerError({ kind: "NotAllowed", message: "PRIVATE_TABLE:secret" }), "structure", "structure-denied"],
    [new ServerError({ kind: "NotAllowed", message: "PRIVATE_TABLE:secret" }), "data", "write-denied"],
    [new Error("IAM error: Not allowed to define table PRIVATE_TABLE"), "structure", "structure-denied"],
    [new ServerError({ kind: "NotAllowed", details: { kind: "Auth", details: { kind: "SessionExpired" } }, message: "PRIVATE_TABLE:secret" }), "data", "session"],
    [new ServerError({ kind: "Validation", message: "PRIVATE_TABLE:secret" }), "data", "schema"],
    [new Error("Couldn't coerce value for field secret"), "data", "schema"],
    [new ServerError({ kind: "Query", details: { kind: "TransactionConflict" }, message: "PRIVATE_TABLE:secret" }), "data", "stale"],
    [new CallTerminatedError(), "data", "network"],
    [new Error("Found field 'secret', but no such field exists for table 'PRIVATE_TABLE'"), "data", "field-missing"],
    [new Error("Error while processing event guard: An error occurred: PRIVATE_TABLE:secret"), "data", "rejected"],
    [new ServerError({ kind: "Internal", message: "PRIVATE_TABLE:secret commit outcome" }), "data", "unknown"],
    [new Error("workspace-read-only"), "data", "maintenance"],
    [new Error("bulk-live-not-quiet"), "data", "preflight-connection"],
    [new Error("PRIVATE_TABLE:secret unrelated failure"), "data", "unknown"],
  ] as const;
  for (const [error, surface, code] of cases) {
    const issue = issueFromWriteCause(error, surface);
    expect(issue.code).toBe(code);
    expect(writeIssueText(issue, "zh")).not.toMatch(/PRIVATE_TABLE|secret|Error/);
    expect(writeIssueText(issue, "en")).not.toMatch(/PRIVATE_TABLE|secret|Error/);
  }
});

test("明确拒绝写「没有保存」，结果不明才写「未能确认」；部分成功给出行数", () => {
  for (const code of ["schema", "write-denied", "stale", "missing", "maintenance", "quota-limit", "field-missing", "rejected"] as const) {
    expect(writeIssueText({ code }, "zh")).toStartWith("没有保存：");
    expect(writeIssueText({ code }, "en")).toStartWith("Not saved: ");
  }
  for (const code of ["unknown", "unconfirmed", "network"] as const) {
    expect(writeIssueText({ code }, "zh")).not.toContain("没有保存");
    expect(writeIssueText({ code }, "en")).not.toContain("Not saved");
  }
  expect(writeIssueText({ code: "schema", savedRows: 2 }, "zh")).toStartWith("已保存 2 行，其余未完成。没有保存：");
  expect(writeIssueText({ code: "schema", savedRows: 1 }, "en")).toStartWith("1 row was saved, but not the whole batch. Not saved: ");
});

test("ordinary archived-workbook rejection explicitly preserves the edit in both languages", () => {
  const rejection = new ServerError({ kind: "Thrown", message: "Error while processing event record_activity: An error occurred: workbook:trash-read-only" });
  const issue = issueFromWriteCause(rejection, "data");
  expect(issue).toEqual({ code: "workbook-archived" });
  expect(writeIssueText(issue, "zh")).toBe("没有保存：此工作簿已移入回收站。请保留你的更改，待管理员恢复后重新核对。");
  expect(writeIssueText(issue, "en")).toBe("Not saved: this workbook is in the trash. Keep your changes and check again after an admin restores it.");
});

test("a #945 conditional conflict exposes no member, record ID or value in the topbar", () => {
  const result = issueFromRuntime({
    code: "conflict", message: "PRIVATE_TABLE:abc updated by Alice", retryable: false,
    conflict: { recordId: "records:abc", fieldKey: "amount", baseValue: 1, attemptedValue: 2, currentValue: 3, actorName: "Alice" },
  });
  expect(result).toEqual({ code: "cell-conflict" });
  const message = writeIssueText(result, "zh");
  expect(message).toContain("核对当前值");
  expect(message).not.toMatch(/abc|Alice|PRIVATE_TABLE/);
});

test("generic disconnect does not promise an automatic readback", () => {
  expect(writeIssueText({ code: "network" }, "zh")).toContain("先核对");
  expect(writeIssueText({ code: "network" }, "zh")).not.toContain("正在核对");
  expect(writeIssueText({ code: "checking" }, "zh")).toContain("正在核对原次导入");
  expect(writeIssueText({ code: "unconfirmed" }, "zh")).toContain("不要重复提交");
});

test("legacy quota events explain the resource, without inventing a limit", () => {
  const legacy = new ServerError({
    kind: "Internal",
    message: "Error while processing event resource_quota_guard: An error occurred: quota-fields-exceeded",
  });
  const issue = issueFromWriteCause(legacy);
  expect(issue).toEqual({ code: "field-limit" });
  expect(writeIssueText(issue, "zh")).toContain("单表字段数");
  expect(writeIssueText(issue, "zh")).not.toMatch(/resource_quota|quota-fields/);
  expect(issueFromWriteCause(new Error("quota-records-exceeded"))).toEqual({ code: "record-limit" });
  expect(issueFromWriteCause(new Error("quota-sheets-exceeded"))).toEqual({ code: "table-limit" });
  expect(issueFromWriteCause(new Error("some custom trigger said quota-records-exceeded"))).toEqual({ code: "unknown" });
});

test("零增长上限不建议用户删除数据，也不从数值猜测过期原因", () => {
  for (const code of ["record-limit", "field-limit", "table-limit"] as const) {
    const text = writeIssueText({ code, limit: 0 }, "zh");
    expect(text).toContain("保留已有数据");
    expect(text).not.toMatch(/删除|试用到期/);
  }
});
