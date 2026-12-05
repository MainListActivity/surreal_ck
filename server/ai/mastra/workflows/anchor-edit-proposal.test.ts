import { describe, expect, test } from "bun:test";
import {
  matchAnchorField,
  planAnchorEditProposal,
  REASON_AMBIGUOUS_ANCHOR,
  REASON_NO_ANCHOR,
  REASON_VALUE_UNCLEAR,
} from "./row-proposal-supplement";

const FIELDS = [
  { key: "declared_amount", label: "申报金额" },
  { key: "interest_amount", label: "利息" },
  { key: "claim_nature", label: "债权性质" },
  { key: "review_status", label: "审查状态" },
  { key: "reviewed_amount", label: "审定金额" },
];

const ANCHOR = {
  recordId: "ent_claims:c08",
  sheetId: "sheet:claims",
  label: "盛达企业咨询中心 || 360000",
  fields: FIELDS,
};

describe("matchAnchorField — 从口语化请求里认出字段（JJI-012）", () => {
  test("完整显示名命中即唯一", () => {
    const matched = matchAnchorField("把上一轮那一条的债权性质改为劳动债权", FIELDS);
    expect(matched.field?.key).toBe("claim_nature");
  });

  test("核心词命中多个时判为歧义（申报金额 / 审定金额）", () => {
    const matched = matchAnchorField("把上一轮那一条的金额改成 360000", FIELDS);
    expect(matched.field).toBeUndefined();
    expect(matched.candidates.map((item) => item.key).sort()).toEqual(["declared_amount", "reviewed_amount"]);
  });

  test("认不出字段时候选为空", () => {
    const matched = matchAnchorField("把上一轮那一条改一下", FIELDS);
    expect(matched.field).toBeUndefined();
    expect(matched.candidates).toHaveLength(0);
  });
});

describe("planAnchorEditProposal — 锚点续用判定（JJI-012）", () => {
  test("明确写入备注时保留冒号后的完整内容，定位条件里的审定金额不算写入字段", () => {
    const fields = [...FIELDS,
      { key: "evidence_note", label: "证据材料说明", fieldType: "text" },
      { key: "review_opinion", label: "审查意见", fieldType: "text" },
    ];
    const task = "为刚才指出的第一条缺失审定金额的记录生成写入备注的提案，拟写入内容为：待核实合同、签收单，审定后登记。";
    const plan = planAnchorEditProposal(task, { anchor: { ...ANCHOR, fields } });
    expect(plan).toMatchObject({
      kind: "proposal", field: { key: "review_opinion" }, mappedFrom: "备注", value: "待核实合同、签收单，审定后登记。",
    });
    const withExact = [...fields, { key: "note", label: "备注", fieldType: "text" }];
    expect(planAnchorEditProposal(task, { anchor: { ...ANCHOR, fields: withExact } })).toMatchObject({ field: { key: "note" } });
    const noField = task.replace("写入备注的", "");
    expect(planAnchorEditProposal(noField, { anchor: { ...ANCHOR, fields } }).kind).toBe("blocked");
  });

  test("锚点唯一 + 字段明确 + 值明确 → 产出单字段写回目标", () => {
    const plan = planAnchorEditProposal("把上一轮指出的那一条的债权性质改为劳动债权", { anchor: ANCHOR });
    expect(plan).toEqual({
      kind: "proposal",
      sheetId: "sheet:claims",
      recordId: "ent_claims:c08",
      value: "劳动债权",
      field: { key: "claim_nature", label: "债权性质" },
    });
  });

  test("不是写入请求 → skip（不打扰普通问答）", () => {
    const plan = planAnchorEditProposal("上一轮那一条现在是什么状态？", { anchor: ANCHOR });
    expect(plan.kind).toBe("skip");
  });

  test("锚点不唯一 → blocked 并说明缺哪一项", () => {
    const plan = planAnchorEditProposal("把上一轮指出的那一条的债权性质改为劳动债权", { ambiguous: true });
    expect(plan.kind).toBe("blocked");
    expect(plan.kind === "blocked" ? plan.reason : "").toBe(REASON_AMBIGUOUS_ANCHOR);
  });

  test("没有锚点 → blocked 并说明要补什么", () => {
    const plan = planAnchorEditProposal("把上一轮指出的那一条的债权性质改为劳动债权", {});
    expect(plan.kind === "blocked" ? plan.reason : "").toBe(REASON_NO_ANCHOR);
  });

  test("值界不清 → blocked（沿用 FV06 的目标值说明）", () => {
    const plan = planAnchorEditProposal("把上一轮指出的那一条的债权性质改为了劳动债权", { anchor: ANCHOR });
    expect(plan.kind === "blocked" ? plan.reason : "").toBe(REASON_VALUE_UNCLEAR);
  });

  test("字段有歧义 → blocked 并列出歧义字段", () => {
    const plan = planAnchorEditProposal("把上一轮指出的那一条的金额改为 360000", { anchor: ANCHOR });
    expect(plan.kind).toBe("blocked");
    const reason = plan.kind === "blocked" ? plan.reason : "";
    expect(reason).toEqual({ code: "fieldAmbiguous", fields: ["申报金额", "审定金额"] });
  });

  test("完全没指字段 → blocked 并列出可选字段", () => {
    const plan = planAnchorEditProposal("把上一轮指出的那一条改为 360000", { anchor: ANCHOR });
    expect(plan.kind).toBe("blocked");
    const reason = plan.kind === "blocked" ? plan.reason : "";
    expect(reason).toEqual({ code: "chooseField", fields: expect.arrayContaining(["债权性质"]) });
  });
});
