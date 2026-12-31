import { expect, test } from "bun:test";
import { buildMinutesPrompt, generateMinutes, MinutesError, parseMinutes, type MinutesInput } from "./minutes";

const base = new Date("2026-12-02T02:00:00Z");
const input: MinutesInput = {
  title: "华东机械案周例会",
  kind: "private",
  context: "议程：债权审查进度",
  startedAt: base,
  participants: [{ id: "PA_wang", name: "王律师", role: "host" }, { id: "PA_li", name: "李助理", role: "speaker" }],
  caseInfo: { caseName: "华东机械有限公司破产清算案", caseNumber: "（2026）沪03破12号", procedureType: "liquidation" },
  names: ["中兴银行股份有限公司", " 华东精密供应链有限公司 ", "中兴银行股份有限公司", "", "张三"],
  utterances: [
    { speakerId: "PA_wang", speakerName: "王律师", text: "好，我们开始。", at: base },
    { speakerId: "PA_li", speakerName: "李助理", text: "审查完了九十八笔。", at: new Date(base.getTime() + 60_000) },
    { speakerId: "PA_guest", speakerName: "访客", text: "我补充一句。", at: new Date(base.getTime() + 120_000) },
  ],
};

test("提示词带会议信息、案件背景、议程，发言按顺序编号并标注角色", () => {
  const prompt = buildMinutesPrompt(input);
  expect(prompt).toContain("- 会议名称：华东机械案周例会");
  expect(prompt).toContain("团队内部会议");
  expect(prompt).toContain("2026年12月2日 星期三 10:00 开始，约 2 分钟（北京时间）");
  expect(prompt).toContain("- 王律师（主持人）：发言 1 条");
  expect(prompt).toContain("- 访客：发言 1 条");
  expect(prompt).toContain("- 发言音轨：3 个（每个参会设备一个音轨）");
  expect(prompt).toContain("## 案件名单（工作区登记的债权人及联系人，仅用于核对名称写法）\n中兴银行股份有限公司、华东精密供应链有限公司、张三");
  expect(buildMinutesPrompt({ ...input, names: [] })).not.toContain("## 案件名单");
  const unnamed = buildMinutesPrompt({
    ...input,
    participants: [{ id: "PA_wang", name: "未设置姓名", role: "host" }],
    utterances: [{ speakerId: "PA_wang", speakerName: "未设置姓名", text: "好。", at: base }, { speakerId: "PA_x", speakerName: "参会人", text: "嗯。", at: base }],
  });
  expect(unnamed).toContain("- 未设置姓名（主持人）：发言 1 条");
  expect(unnamed).toContain("[#1 10:00:00] 未设置姓名（主持人）：好。\n[#2 10:00:00] 未设置姓名：嗯。");
  expect(unnamed).not.toContain("参会人：");
  expect(prompt).toContain("- 案号：（2026）沪03破12号");
  expect(prompt).toContain("- 程序类型：破产清算");
  expect(prompt).not.toContain("受理法院");
  expect(prompt).toContain("## 主持人补充的背景与议程（仅供理解语境）\n议程：债权审查进度");
  expect(prompt).toContain("## 发言记录（共 3 条");
  expect(prompt).toContain("[#1 10:00:00] 王律师（主持人）：好，我们开始。\n[#2 10:01:00] 李助理（发言人）：审查完了九十八笔。\n[#3 10:02:00] 访客：我补充一句。");
});

test("解析纪要：补默认值、去掉越界与重复的发言编号", () => {
  const minutes = parseMinutes("```json\n" + JSON.stringify({
    summary: "讨论了审查进度。",
    topics: [{ title: "债权审查", points: ["已审九十八笔"], refs: [2, 2, 9, 0] }],
    decisions: [{ content: "继续审查", status: "pending", refs: [1] }],
    actionItems: [{ task: "发补正通知", owner: null, due: "2026-12-09", dueSaid: "下周三之前", refs: [3] }],
    checks: [{ kind: "name", content: "转写为中信银行，已按名单更正为中兴银行", refs: [5, 1] }],
    requests: [{ party: "华辰建设有限公司（代理人刘经理）", content: "变价方案前听取意见", status: "unanswered", response: null, refs: [3, 3] }],
  }) + "\n```", 3);
  expect(minutes.topics[0]!.refs).toEqual([2]);
  expect(minutes.actionItems[0]).toMatchObject({ due: "2026-12-09", dueSaid: "下周三之前" });
  expect(minutes.checks).toEqual([{ kind: "name", content: "转写为中信银行，已按名单更正为中兴银行", refs: [1] }]);
  expect(minutes.requests).toEqual([{ party: "华辰建设有限公司（代理人刘经理）", content: "变价方案前听取意见", status: "unanswered", response: null, refs: [3] }]);
  expect(parseMinutes(JSON.stringify({ summary: "旧版纪要", caveats: ["x"] }), 1)).toMatchObject({ checks: [], requests: [] });
  expect(() => parseMinutes(JSON.stringify({ summary: "x", checks: [{ kind: "瞎写", content: "y" }] }), 3)).toThrow();
  const mixed = parseMinutes(JSON.stringify({ summary: "需对照录音 and 申报材料核实，复核 or 不复核", checks: [{ kind: "amount", content: "对照 Android and iOS 版本" }] }), 1);
  expect(mixed.summary).toBe("需对照录音 and 申报材料核实，复核 or 不复核");
  expect(mixed.checks[0]?.content).toBe("对照 Android and iOS 版本");
  expect(parseMinutes(JSON.stringify({ summary: "x", requests: [{ party: "甲", content: "复核", status: "partial", response: "只答复了期限" }] }), 1).requests[0]?.status).toBe("partial");
  expect(minutes.openQuestions).toEqual([]);
  expect(minutes.caveats).toEqual([]);
  expect(() => parseMinutes(JSON.stringify({ summary: "x", decisions: [{ content: "y", status: "通过", refs: [] }] }), 3)).toThrow();
});

test("调 Vertex：带系统提示、结构约束与令牌；跳过思考片段；错误转成可读原因", async () => {
  const calls: { url: string; body: Record<string, unknown>; auth: string | null }[] = [];
  const reply = (status: number, body: unknown) => async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown>, auth: new Headers(init.headers).get("authorization") });
    return new Response(JSON.stringify(body), { status });
  };
  const config = { project: "p1", location: "global", model: "gemini-3.5-flash", token: async () => "tok" };
  const minutes = await generateMinutes({ ...input, uiLocale: "en" }, config, reply(200, {
    candidates: [{ content: { parts: [{ text: "思考中", thought: true }, { text: JSON.stringify({ summary: "开了会。", refs: [] }) }] }, finishReason: "STOP" }],
  }));
  expect(minutes.summary).toBe("开了会。");
  expect(calls[0]!.url).toBe("https://aiplatform.googleapis.com/v1/projects/p1/locations/global/publishers/google/models/gemini-3.5-flash:generateContent");
  expect(calls[0]!.auth).toBe("Bearer tok");
  const instruction = calls[0]!.body.systemInstruction as { parts: { text: string }[] };
  expect(instruction.parts[0]?.text).toContain("Write your summary and analysis in English");
  expect(instruction.parts[0]?.text).toContain("Preserve names, direct quotations, citations, dueSaid");
  const generation = calls[0]!.body.generationConfig as { responseMimeType: string; responseSchema: { required: string[] } };
  expect(generation.responseMimeType).toBe("application/json");
  expect(generation.responseSchema.required).toContain("actionItems");
  expect(generation.responseSchema.required).toContain("checks");
  expect(generation.responseSchema.required).toContain("requests");
  expect(JSON.stringify(calls[0]!.body.systemInstruction)).toContain("发言人按参会设备的麦克风音轨识别");

  await expect(generateMinutes(input, { ...config, location: "us-central1" }, reply(429, { error: { message: "Resource exhausted" } })))
    .rejects.toThrow(new MinutesError("modelUnavailable", "模型调用失败（429）：Resource exhausted"));
  expect(calls[1]!.url.startsWith("https://us-central1-aiplatform.googleapis.com/")).toBe(true);
  await expect(generateMinutes(input, config, reply(200, { candidates: [{ content: { parts: [] }, finishReason: "SAFETY" }] })))
    .rejects.toThrow("模型没有返回纪要（SAFETY）");
  await expect(generateMinutes({ ...input, utterances: [] }, config, reply(200, {}))).rejects.toThrow("还没有发言记录");
});

test("按发起人的当地日期生成新纪要", () => {
  const prompt = buildMinutesPrompt({ ...input, timeZone: "America/Phoenix" });
  expect(prompt).toContain("2026年12月1日 星期二 19:00 开始，约 2 分钟（America/Phoenix）");
});
