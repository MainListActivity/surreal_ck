// 读取 QA 已独立取得的观察值；完全不访问网络，不上传原始 trace。缺样本=跳过，不报通过。
import { expect, test } from "@playwright/test";
import { withinMaximums } from "../meeting/thresholds";

test.use({ screenshot: "off", trace: "off", video: "off" });
const metrics = [
  { id: "M05", env: "MEETING_QA_SYNC_MS", count: 4, limit: 3000 },
  { id: "M09", env: "MEETING_QA_EXIT_MS", count: 3, limit: 3000 },
  { id: "M13", env: "MEETING_QA_TIMELINE_MS", count: 6, limit: 2000 },
] as const;
for (const item of metrics) {
  test(`${item.id} 独立 QA 只读测值复算（不代替整框验收）`, () => {
    const sample = process.env[item.env];
    test.skip(sample === undefined, "未提供对应验收场景的真实脱敏测值");
    // 只有候选版本明确且已取得全部样本才能形成可追溯读数。绝不回显输入值。
    expect(/^[a-f0-9]{40}$/.test(process.env.MEETING_QA_CANDIDATE_SHA ?? ""), "缺少有效的候选 SHA").toBe(true);
    expect(withinMaximums(sample!, item.count, item.limit), "样本数量、单位、格式或阈值不合格").toBe(true);
  });
}
