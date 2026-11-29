import { describe, expect, test } from "bun:test";
import { RecordId, type Surreal } from "surrealdb";
import {
  readSessionMemory,
  rememberAnchor,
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
      anchor("ent_claims:c08", "盛达企业咨询中心 || 360000"),
      anchor("ent_claims:c12", "远航供应链有限公司 || 76000"),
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
