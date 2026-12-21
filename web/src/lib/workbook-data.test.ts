import { describe, expect, test } from "bun:test";
import { workbookReadEn } from "./i18n/workbook-read.en";
import { StringRecordId } from "surrealdb";
import type { GridColumnDef, ViewParams } from "@surreal-ck/shared/dto";
import {
  buildSelect,
  describeLoadError,
  describeWriteError,
  prepareRecordFields,
} from "./workbook-data";

const columns: GridColumnDef[] = [
  { key: "name", label: "名称", fieldType: "text" },
  { key: "amount", label: "金额", fieldType: "decimal" },
  { key: "status", label: "状态", fieldType: "single_select", options: ["新", "旧"] },
  { key: "owner", label: "负责人", fieldType: "reference", referenceTable: "app_user" },
];

describe("buildSelect", () => {
  test("默认按创建时间、ID 排序，表名仍参数化", () => {
    const built = buildSelect("ent_items", {}, columns, { limit: 100, start: 0 });
    expect(built.sql).toBe("SELECT * FROM type::table($tb) ORDER BY created_at ASC, id ASC LIMIT 100 START 0");
    expect(built.bindings).toEqual({ tb: "ent_items" });
  });

  test("过滤值参数化，多条件支持 OR", () => {
    const view: ViewParams = {
      filters: [
        { key: "name", op: "contains", value: "李" },
        { key: "amount", op: "gte", value: 100 },
      ],
      filterMode: "or",
    };
    const built = buildSelect("ent_items", view, columns, { limit: 50, start: 0 });
    expect(built.sql).toBe(
      "SELECT * FROM type::table($tb) WHERE name CONTAINS $f0 OR amount >= $f1 ORDER BY created_at ASC, id ASC LIMIT 50 START 0",
    );
    expect(built.bindings).toEqual({ tb: "ent_items", f0: "李", f1: 100 });
  });

  test("排序仅接受 schema 中存在的字段", () => {
    const built = buildSelect(
      "ent_items",
      { sorts: [{ key: "status", direction: "asc" }, { key: "evil; DROP TABLE x", direction: "desc" }] },
      columns,
      { limit: 50, start: 0 },
    );
    expect(built.sql).toBe("SELECT * FROM type::table($tb) ORDER BY status ASC, id ASC LIMIT 50 START 0");
  });

  test("多列排序保留列优先级，最后用 ID 兜底", () => {
    const built = buildSelect(
      "ent_items",
      { sorts: [{ key: "amount", direction: "desc" }, { key: "status", direction: "asc" }] },
      columns,
      { limit: 50, start: 0 },
    );
    expect(built.sql).toContain("ORDER BY amount DESC, status ASC, id ASC");
  });

  test("reference 过滤绑定 RecordId，普通文本保持 string", () => {
    const built = buildSelect(
      "ent_items",
      { filters: [
        { key: "owner", op: "eq", value: "app_user:u1" },
        { key: "name", op: "eq", value: "app_user:not-id" },
      ] },
      columns,
      { limit: 50, start: 0 },
    );
    expect(built.bindings.f0).toBeInstanceOf(StringRecordId);
    expect(String(built.bindings.f0)).toBe("app_user:u1");
    expect(built.bindings.f1).toBe("app_user:not-id");
  });
});

describe("DataTableRuntime 共用的纯边界辅助", () => {
  test("prepareRecordFields 包装 reference 并省略 nullish 字段", () => {
    const result = prepareRecordFields(
      { name: "事项 A", owner: "app_user:u1", amount: null },
      columns,
    );
    expect(result.name).toBe("事项 A");
    expect(result.owner).toBeInstanceOf(StringRecordId);
    expect(String(result.owner)).toBe("app_user:u1");
    expect("amount" in result).toBe(false);
  });

  test("权限错误转换为统一中文语义", () => {
    expect(describeWriteError(new Error("IAM error: Not enough permissions"))).toContain("权限");
  });

  test("回收站依赖错误说明阻止原因和处理办法", () => {
    expect(describeWriteError(new Error("workbook:running-workflow-blocks-trash"))).toContain("工作流");
    expect(describeWriteError(new Error("workbook:open-meeting-blocks-trash"))).toContain("请先结束会议，或等待会议到期");
    expect(describeWriteError(new Error("workbook:unresolved-meeting-blocks-trash"))).toContain("线上会议");
    expect(describeWriteError(new Error("workbook:active-claim-link-blocks-trash"))).toContain("请在「债权人填报链接」中作废仍生效的链接");
    expect(workbookReadEn.trashOpenMeeting).toContain("End the meeting or wait");
    expect(workbookReadEn.trashActiveClaimLink).toContain("Revoke");
    expect(workbookReadEn.trashActiveClaimLink).toContain("Creditor filing links");
  });
});

describe("describeLoadError", () => {
  test("连接中断不暴露 SDK 异常类名", () => {
    const err = Object.assign(new Error("The call has been terminated because the connection was closed"), { name: "CallTerminatedError" });
    const text = describeLoadError(err);
    expect(text).toBe("与数据库的连接中断，工作簿列表没有加载出来。");
    expect(text).not.toContain("CallTerminatedError");
  });

  test("权限与未知错误给出中文说明", () => {
    expect(describeLoadError(new Error("IAM error: Not enough permissions"))).toBe("没有权限读取工作簿列表。");
    expect(describeLoadError("boom")).toBe("工作簿列表加载失败。");
  });
});
