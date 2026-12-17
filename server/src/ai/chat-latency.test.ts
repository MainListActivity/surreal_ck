import { describe, expect, test } from "bun:test";
import { ChatLatency, chatLatency, chatModelTiming, inChatClassification, inChatLatency, timeChatDecision } from "./chat-latency";

describe("AI 首文本相对计时", () => {
  test("不把空串、元数据、推理或工具帧计成正文，仅保留固定标记且最多 8 个样本", async () => {
    let now = 800;
    const t = new ChatLatency(() => now);
    await inChatLatency(async () => {
      now = 801; t.mark("oidcVerified");
      now = 805;
      await inChatClassification(async () => {
        await timeChatDecision(async () => { now = 813; await Promise.resolve(); });
        const c = chatModelTiming(false);
        now = 822; c?.returned();
      });
      now = 825;
      const model = chatModelTiming(true);
      now = 833; model?.returned(); model?.part({ type: "stream-start" });
      now = 835; model?.part({ type: "response-metadata", delta: "api secret" });
      now = 837; model?.part({ type: "reasoning-delta", delta: "private thought" });
      now = 840; model?.part({ type: "tool-input-start", delta: "customer id" });
      now = 845; model?.part({ type: "text-delta", delta: " " });
      now = 850; model?.part({ type: "text-delta", delta: "user answer" });
      now = 855; model?.part({ type: "text-delta", delta: "rest" });
      t.mark("firstTextPublished");
      now = 858; t.mark("firstTextSent"); t.mark("oidcVerified");
      for (let i = 0; i < 8; i++) chatModelTiming(true)?.returned();
    }, t);
    const s = t.snapshot();
    expect(s.stages).toEqual({ oidcVerified: 1, firstTextPublished: 55, firstTextSent: 58 });
    expect(s.models.slice(0, 3)).toEqual([
      { kind: "decision", streaming: false, ms: { call: 5, returned: 13 } },
      { kind: "classify", streaming: false, ms: { call: 13, returned: 22 } },
      { kind: "answer", streaming: true, ms: { call: 25, returned: 33, firstEvent: 37, firstReasoning: 37, firstTool: 40, firstText: 50 } },
    ]);
    expect(s.models).toHaveLength(8);
    expect(s.modelCalls).toBe(11);
    expect(JSON.stringify(s)).not.toMatch(/api secret|private thought|customer id|user answer|rest/);
    expect(chatModelTiming(true)).toBeUndefined();
  });

  test("两条并发请求交换让出执行权，计时作用域、模型类别和旧快照彼此隔离", async () => {
    let releaseA!: () => void, releaseB!: () => void;
    const aStarted = new Promise<void>(r => { releaseA = r; });
    const bStarted = new Promise<void>(r => { releaseB = r; });
    const a = new ChatLatency(), b = new ChatLatency();
    await Promise.all([
      inChatLatency(async () => inChatClassification(async () => {
        const phase = chatModelTiming(false);
        releaseA();
        await bStarted;
        expect(chatLatency()).toBe(a);
        phase?.returned();
      }), a),
      inChatLatency(async () => {
        await aStarted;
        releaseB();
        expect(chatLatency()).toBe(b);
        const phase = chatModelTiming(true);
        phase?.returned();
        phase?.part({ type: "text-delta", delta: "synthetic" });
      }, b),
    ]);
    expect(a.snapshot().models.map(row => row.kind)).toEqual(["classify"]);
    expect(b.snapshot().models.map(row => row.kind)).toEqual(["answer"]);
    const old = a.snapshot();
    a.mark("firstTextPublished");
    expect(old.stages.firstTextPublished).toBeUndefined();
    expect(chatLatency()).toBeUndefined();
  });
});
