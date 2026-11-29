import { describe, expect, test } from "bun:test";
import { RecordId, StringRecordId } from "surrealdb";
import {
  collectReferenceIds,
  collectReferenceSpecs,
  resolveReferenceLabels,
  scrubRecordIds,
  toRecordIdString,
  UNRESOLVED_REFERENCE_LABEL,
  withReferenceLabels,
} from "./reference-display";
import { BANKRUPTCY_CLAIM_COLUMNS, BANKRUPTCY_CREDITORS } from "./fixtures/bankruptcy-claims";

function makeReferenceSession(options: { visible?: boolean } = {}) {
  const calls: { sql: string; vars?: Record<string, unknown> }[] = [];
  const visible = options.visible ?? true;
  return {
    calls,
    async query(sql: string, vars?: Record<string, unknown>) {
      calls.push({ sql, vars });
      const wanted = new Set(((vars?.ids as Array<{ toString(): string }>) ?? []).map((id) => String(id)));
      if (!visible) return [[]];
      return [BANKRUPTCY_CREDITORS
        .filter((creditor) => wanted.has(creditor.id))
        .map((creditor) => ({ id: creditor.id, creditor_name: creditor.creditor_name }))];
    },
  };
}

describe("collectReferenceSpecs — 列定义 → 引用规格（JJI-010）", () => {
  test("stored 蛇形键与前端驼峰键都能识别", () => {
    const stored = collectReferenceSpecs(BANKRUPTCY_CLAIM_COLUMNS);
    expect(stored.get("creditor")).toEqual({
      table: "ent_claims_creditors",
      displayKey: "creditor_name",
    });

    const camel = collectReferenceSpecs([{
      key: "creditor",
      fieldType: "reference",
      referenceTable: "ent_claims_creditors",
      referenceDisplayKey: "creditor_name",
    }]);
    expect(camel.get("creditor")?.table).toBe("ent_claims_creditors");
  });

  test("非引用列不产出规格", () => {
    const specs = collectReferenceSpecs([{ key: "declared_amount", field_type: "decimal" }]);
    expect(specs.size).toBe(0);
  });
});

describe("引用解析与占位（JJI-010）", () => {
  test("统一识别记录标识的不同形态，并拒绝不安全的对象表名", () => {
    const id = new RecordId("ent_creditors", "甲 公司");
    expect(toRecordIdString(id)).toBe(id.toString());
    expect(toRecordIdString(new StringRecordId(id))).toBe(id.toString());
    expect(toRecordIdString({ tb: "ent_creditors", id: "甲 公司" })).toBe(id.toString());
    expect(toRecordIdString({ tb: "ent_creditors", id: 120 })).toBe("ent_creditors:120");
    expect(toRecordIdString("ent_creditors:huachen")).toBe("ent_creditors:huachen");
    for (const value of ["没有冒号", null, { tb: "错误;表名", id: "甲" }, { tb: "ent_creditors", id: true }]) {
      expect(toRecordIdString(value)).toBeNull();
    }
  });

  test("解析出的标签是债权人名称，不是内部记录 id", async () => {
    const session = makeReferenceSession();
    const specs = collectReferenceSpecs(BANKRUPTCY_CLAIM_COLUMNS);
    const ids = collectReferenceIds({ creditor: "ent_claims_creditors:huachen" }, specs);
    const labels = await resolveReferenceLabels(session as never, ids, specs);

    expect(labels.get("ent_claims_creditors:huachen")).toBe("华辰建设有限公司");
  });

  test("查不到（越权/已删除）的引用走中文占位，不回退裸 id", async () => {
    const session = makeReferenceSession({ visible: false });
    const specs = collectReferenceSpecs(BANKRUPTCY_CLAIM_COLUMNS);
    const ids = collectReferenceIds({ creditor: "ent_claims_creditors:missing" }, specs);
    const labels = await resolveReferenceLabels(session as never, ids, specs);

    const display = withReferenceLabels({ creditor: "ent_claims_creditors:missing" }, specs, labels);
    expect(display.creditor).toBe(UNRESOLVED_REFERENCE_LABEL);
    expect(String(display.creditor)).not.toContain("ent_claims_creditors");
  });

  test("数组型引用逐项替换", async () => {
    const session = makeReferenceSession();
    const specs = collectReferenceSpecs(BANKRUPTCY_CLAIM_COLUMNS);
    const values = { creditor: [
      new RecordId("ent_claims_creditors", "huachen"),
      new StringRecordId("ent_claims_creditors:tax"),
      { tb: "ent_claims_creditors", id: "li" },
      "ent_claims_creditors:missing",
    ] };
    const ids = collectReferenceIds(values, specs);
    expect(ids).toEqual([
      "ent_claims_creditors:huachen", "ent_claims_creditors:tax",
      "ent_claims_creditors:li", "ent_claims_creditors:missing",
    ]);
    const labels = await resolveReferenceLabels(session as never, ids, specs);
    expect(withReferenceLabels(values, specs, labels).creditor).toEqual([
      "华辰建设有限公司", "江州市税务局", "李某", UNRESOLVED_REFERENCE_LABEL,
    ]);
  });
});

describe("scrubRecordIds — 答复文本里的裸 id 清理（JJI-010）", () => {
  test("已知引用 id 换成名称，未知业务记录 id 换成中文占位", () => {
    const labels = new Map([["ent_claims_creditors:huachen", "华辰建设有限公司"]]);
    const text = "债权人是 ent_claims_creditors:huachen，另有记录 ent_claims:c08 需要复核。";
    const scrubbed = scrubRecordIds(text, labels);
    expect(scrubbed).toContain("华辰建设有限公司");
    expect(scrubbed).toContain(UNRESOLVED_REFERENCE_LABEL);
    expect(scrubbed).not.toContain("ent_claims_creditors:");
  });

  test("结构 id（数据表/工作簿）保持原样，不制造噪声", () => {
    const text = "数据表 sheet:claims 的记录已复核。";
    expect(scrubRecordIds(text)).toBe(text);
  });

  test("完整转义标识与截断片段都换成可读标签或中文占位", () => {
    const id = new RecordId("ent_claims", "3effcd65-732f-4c96").toString();
    const labels = new Map([[id, "华辰建设有限公司 || 2800000 || 待审查"]]);
    expect(scrubRecordIds(`${id} / 记录 3effcd65… / 记录 9173abcd...`, labels)).toBe(
      `华辰建设有限公司 || 2800000 || 待审查 / 华辰建设有限公司 || 2800000 || 待审查 / ${UNRESOLVED_REFERENCE_LABEL}`,
    );
  });
});
