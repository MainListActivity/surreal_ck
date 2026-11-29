import { describe, expect, test } from "bun:test";
import {
  collectReferenceIds,
  collectReferenceSpecs,
  resolveReferenceLabels,
  scrubRecordIds,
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
    const ids = collectReferenceIds(
      { creditor: ["ent_claims_creditors:huachen", "ent_claims_creditors:tax"] },
      specs,
    );
    const labels = await resolveReferenceLabels(session as never, ids, specs);
    const display = withReferenceLabels(
      { creditor: ["ent_claims_creditors:huachen", "ent_claims_creditors:tax"] },
      specs,
      labels,
    );
    expect(display.creditor).toEqual(["华辰建设有限公司", "江州市税务局"]);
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
});
