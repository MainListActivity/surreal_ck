import { describe, expect, test } from "bun:test";
import { RecordId, type Surreal } from "surrealdb";
import {
  readSessionMemory,
  MAX_SESSION_ANCHORS,
  rememberAnchor,
  rememberAnchors,
  rememberAnswer,
  repeatsPreviousAnswer,
  resolveSessionKey,
  selectAnchors,
  selectReferralAnchor,
} from "./ai-session-memory";

const KEY = "user:jji-012-memory";

function anchor(recordId: string, label: string, workbookId = "workbook:claims") {
  return { workbookId, sheetId: "sheet:claims", recordId, label };
}

describe("会话锚点记忆（JJI-012）", () => {
  test("同一用户切换工作区时，锚点与上一轮答复分别保留", async () => {
    let database = "ws_claims_a";
    const user = new RecordId("user", "same-user");
    const session = {
      query: async () => [[database, user]],
    } as unknown as Surreal;

    const keyA = await resolveSessionKey(session);
    rememberAnchor(keyA, anchor("ent_claims:c01", "工作区 A"));
    rememberAnswer(keyA, "工作区 A 的答复");

    database = "ws_claims_b";
    const keyB = await resolveSessionKey(session);
    expect(readSessionMemory(keyB)).toBeUndefined();
    rememberAnchor(keyB, anchor("ent_claims:c02", "工作区 B"));
    rememberAnswer(keyB, "工作区 B 的答复");
    expect(readSessionMemory(keyB)?.anchors.map((item) => item.recordId)).toEqual(["ent_claims:c02"]);
    expect(readSessionMemory(keyB)?.lastAnswer).toBe("工作区 B 的答复");

    database = "ws_claims_a";
    const returned = readSessionMemory(await resolveSessionKey(session));
    expect(returned?.anchors.map((item) => item.recordId)).toEqual(["ent_claims:c01"]);
    expect(returned?.lastAnswer).toBe("工作区 A 的答复");
  });

  test("缺少数据库标识时跳过会话记忆", async () => {
    const session = { query: async () => [[undefined, "user:same-user"]] } as unknown as Surreal;
    expect(await resolveSessionKey(session)).toBeUndefined();
  });

  test("兼容仅返回用户 ID 的旧测试桩", async () => {
    const session = { query: async () => [["user:legacy"]] } as unknown as Surreal;
    expect(await resolveSessionKey(session)).toBe("user:legacy");
  });

  test("写入后按最近使用排序，同一条记录覆盖更新不重复", () => {
    rememberAnchor(KEY, anchor("ent_claims:c01", "甲 || 100"));
    rememberAnchor(KEY, anchor("ent_claims:c02", "乙 || 200"));
    rememberAnchor(KEY, anchor("ent_claims:c01", "甲 || 100（已复核）"));

    const memory = readSessionMemory(KEY);
    expect(memory?.anchors).toHaveLength(2);
    expect(memory?.anchors[0]?.recordId).toBe("ent_claims:c01");
    expect(memory?.anchors[0]?.label).toBe("甲 || 100（已复核）");
  });

  test("按工作簿隔离：别的工作簿的锚点不参与本工作簿的指代消解", () => {
    const key = "user:jji-012-scope";
    rememberAnchor(key, anchor("ent_other:a", "别的表", "workbook:other"));
    rememberAnchor(key, anchor("ent_claims:c08", "本表记录", "workbook:claims"));

    const anchors = selectAnchors(readSessionMemory(key), {
      workbookId: "workbook:claims",
      sheetId: "sheet:claims",
    });
    expect(anchors.map((item) => item.recordId)).toEqual(["ent_claims:c08"]);
  });

  test("上轮答复点名的那条优先；点不出或有多条则视为无法唯一定位", () => {
    const anchors = [
      { ...anchor("ent_claims:c08", "盛达企业咨询中心 || 360000"), updatedAt: 1 },
      { ...anchor("ent_claims:c12", "远航供应链有限公司 || 76000"), updatedAt: 1 },
    ];

    const named = selectReferralAnchor(anchors, "其中「远航供应链有限公司 || 76000」这条需要复核。");
    expect(named.anchor?.recordId).toBe("ent_claims:c12");
    expect(named.ambiguous).toBe(false);

    const unnamed = selectReferralAnchor(anchors, "上一轮已汇总 12 条。");
    expect(unnamed.anchor).toBeUndefined();
    expect(unnamed.ambiguous).toBe(true);

    const single = selectReferralAnchor([anchors[0]!], undefined);
    expect(single.anchor?.recordId).toBe("ent_claims:c08");
  });

  test("按上一轮答复里的实际顺序识别序数，金额支持千位分隔符", () => {
    const anchors = [
      { ...anchor("ent_claims:c01", "华辰建设有限公司 || 2800000 || 待审查"), updatedAt: 1 },
      { ...anchor("ent_claims:c10", "华辰建设有限公司 || 220000 || 待审查"), updatedAt: 1 },
      { ...anchor("ent_claims:c12", "远航供应链有限公司 || 76000 || 待审查"), updatedAt: 1 },
    ];
    const answer = "按审查状态汇总，审查中的申报金额合计 2,800,000 元。缺失的记录有：第一条，远航供应链有限公司。第二条，华辰建设有限公司，申报 2,800,000 元。最后一条，华辰建设有限公司，申报 220,000 元。";

    for (const [task, id] of [
      ["为首条生成提案", "ent_claims:c12"],
      ["修改刚才的第 1 条", "ent_claims:c12"],
      ["为第二条生成提案", "ent_claims:c01"],
      ["修改第2行", "ent_claims:c01"],
      ["给最后一条写备注", "ent_claims:c10"],
    ]) {
      expect(selectReferralAnchor(anchors, answer, task)).toMatchObject({ anchor: { recordId: id }, ambiguous: false });
    }
    expect(selectReferralAnchor(anchors, answer, "给第十二条写备注").ambiguous).toBe(true);
    expect(selectReferralAnchor(anchors, answer, "给第一条写备注，拟写入内容为：第二条有相关证据").anchor?.recordId).toBe("ent_claims:c12");
  });

  test("追问唯一点名时优先用该名称，共同名称保持歧义", () => {
    const anchors = [
      { ...anchor("ent_claims:c01", "华辰建设有限公司 || 2800000"), updatedAt: 1 },
      { ...anchor("ent_claims:c10", "华辰建设有限公司 || 220000"), updatedAt: 1 },
      { ...anchor("ent_claims:c12", "远航供应链有限公司 || 76000"), updatedAt: 1 },
    ];
    expect(selectReferralAnchor(anchors, "华辰建设有限公司 || 2800000", "为远航供应链有限公司写备注")).toMatchObject({
      anchor: { recordId: "ent_claims:c12" }, ambiguous: false,
    });
    expect(selectReferralAnchor(anchors, undefined, "给华辰建设有限公司写备注").ambiguous).toBe(true);
  });

  test("答复缺少可辨识名称时，序数使用最近一批的原序且跳过历史锚点", () => {
    const key = "检索批次去重";
    const first = anchor("ent_claims:c01", "华辰建设有限公司");
    const second = anchor("ent_claims:c02", "远航供应链有限公司");
    rememberAnchor(key, first);
    rememberAnchor(key, anchor("ent_claims:c12", "历史记录"));
    rememberAnchors(key, [first, second, first]);
    const anchors = readSessionMemory(key)?.anchors ?? [];

    expect(anchors.map(({ recordId }) => recordId)).toEqual(["ent_claims:c01", "ent_claims:c02", "ent_claims:c12"]);
    expect(selectReferralAnchor(anchors, "共有两条记录。", "为第 1 条写备注").anchor?.recordId).toBe(first.recordId);
    expect(selectReferralAnchor(anchors, undefined, "最后一条").anchor?.recordId).toBe(second.recordId);
    for (const task of ["第零条", "第0条", "第三条", "第一条或第二条"]) {
      expect(selectReferralAnchor(anchors, undefined, task)).toMatchObject({ ambiguous: true });
    }
  });

  test("批次超出缓存上限时，最后一条不会指向缓存末尾", () => {
    const key = "检索批次截断";
    rememberAnchors(key, Array.from({ length: 20 }, (_, index) => anchor(`ent_claims:c${index}`, `申报 ${index}`)));
    const anchors = readSessionMemory(key)?.anchors ?? [];
    expect(anchors).toHaveLength(MAX_SESSION_ANCHORS);
    expect(selectReferralAnchor(anchors, undefined, "为第八行写备注").anchor?.recordId).toBe("ent_claims:c7");
    for (const task of ["第十九条", "第二十条", "第20行", "最后一条"]) {
      expect(selectReferralAnchor(anchors, undefined, task).anchor).toBeUndefined();
    }
  });
});

describe("重复输出识别（JJI-012）", () => {
  test("逐字重复上轮答复 → 判为重复", () => {
    const previous = "上一轮已按全部审查状态汇总：共 12 条，合计 7,481,000 元。";
    expect(repeatsPreviousAnswer(previous, previous)).toBe(true);
    expect(repeatsPreviousAnswer(`${previous}（复核完毕）`, previous)).toBe(true);
  });

  test("不同内容不算重复", () => {
    const previous = "上一轮已按全部审查状态汇总：共 12 条，合计 7,481,000 元。";
    expect(repeatsPreviousAnswer("这一条的建议值是 360000 元。", previous)).toBe(false);
    expect(repeatsPreviousAnswer("短", previous)).toBe(false);
    expect(repeatsPreviousAnswer("短", undefined)).toBe(false);
  });
});

describe("上一轮答复记忆", () => {
  test("记住后可在下一轮读回", () => {
    const key = "user:jii-012-answer";
    rememberAnswer(key, "共 12 条，合计 7,481,000 元。");
    expect(readSessionMemory(key)?.lastAnswer).toContain("7,481,000");
  });
});
