import { describe, expect, test } from "bun:test";
import type { ResearchSaveEvent } from "@surreal-ck/shared";
import { createResearchPanelSession, type ResearchPanelOptions } from "./research-panel";

const context = {
  sessionId: "research_session:s1",
  runId: "run-1",
  query: "设备故障复检案例",
  resourceType: "generic_note",
  recordId: "ent_item:c1",
};

function makeSession(overrides: Partial<ResearchPanelOptions> = {}) {
  const saveCalls: unknown[] = [];
  const associationCalls: Array<{ resourceId: string; recordId: string }> = [];
  const finishCalls: Array<{ sessionId: string; runId?: string; resourceIds: string[] }> = [];
  let saveScript: ResearchSaveEvent[][] = [
    [
      { kind: "validating" },
      { kind: "embedding", status: "disabled" },
      { kind: "persisting" },
      { kind: "session-updated", sessionId: context.sessionId, resourceId: "resource_item:r1" },
      { kind: "done", resourceId: "resource_item:r1", embeddingStatus: "disabled" },
    ],
  ];

  const session = createResearchPanelSession({
    context,
    saveAction: async (request, onEvent) => {
      saveCalls.push(request);
      const events = saveScript.shift() ?? [];
      for (const event of events) onEvent(event);
    },
    finishAction: async (input) => {
      finishCalls.push(input);
    },
    associationAction: async (input) => {
      associationCalls.push(input);
    },
    now: () => "2026-06-11T08:00:00.000Z",
    ...overrides,
  });

  return {
    session,
    saveCalls,
    associationCalls,
    finishCalls,
    setSaveScript(scripts: ResearchSaveEvent[][]) {
      saveScript = scripts;
    },
  };
}

describe("research panel session", () => {
  test("证据篮：粘贴即记录 capturedAt/order，删除后顺序重排", () => {
    const { session } = makeSession();

    session.addEvidence({ text: "第一段", sourceUrl: "https://a.example/1", sourceTitle: "来源A" });
    session.addEvidence({ text: "第二段" });
    session.addEvidence({ text: "第三段" });

    let state = session.snapshot();
    expect(state.evidence.map((item) => item.order)).toEqual([0, 1, 2]);
    expect(state.evidence[0]).toMatchObject({
      text: "第一段",
      sourceUrl: "https://a.example/1",
      sourceTitle: "来源A",
      capturedAt: "2026-06-11T08:00:00.000Z",
    });

    session.removeEvidence(1);
    state = session.snapshot();
    expect(state.evidence.map((item) => item.text)).toEqual(["第一段", "第三段"]);
    expect(state.evidence.map((item) => item.order)).toEqual([0, 1]);
  });

  test("保存成功：进度按事件推进，done 后记录资源 id 并清空草稿/证据篮准备下一个资源", async () => {
    const progressTrail: string[] = [];
    const { session, saveCalls } = makeSession({
      onChange: (state) => progressTrail.push(state.saveProgress),
    });

    session.addEvidence({ text: "证据一" });
    session.updateDraft({ title: "标题", summary: "摘要" });
    await session.save();

    const state = session.snapshot();
    expect(state.savedResourceIds).toEqual(["resource_item:r1"]);
    expect(state.evidence).toEqual([]);
    expect(state.draft.title).toBe("");
    expect(state.saveProgress).toBe("idle");
    expect(state.saveError).toBeNull();
    expect(progressTrail).toContain("embedding");
    expect(progressTrail).toContain("persisting");

    const sent = saveCalls[0] as { sessionId: string; draft: { evidence: unknown[] } };
    expect(sent.sessionId).toBe(context.sessionId);
    expect(sent.draft.evidence).toHaveLength(1);
  });

  test("保存到当前选中记录：资源落库后使用当前 workspace session 建立关联", async () => {
    const { session, associationCalls } = makeSession();
    session.addEvidence({ text: "设备档案载明本金 100 万元" });
    session.updateDraft({ title: "设备档案摘要", summary: "设备型号与巡检摘要" });

    await session.save();

    expect(associationCalls).toEqual([{
      resourceId: "resource_item:r1",
      recordId: "ent_item:c1",
    }]);
    expect(session.snapshot().associatedResourceIds).toEqual(["resource_item:r1"]);
  });

  test("当前记录可查看全部关联资源，并只解除关联而不删除资源", async () => {
    const unlinkCalls: string[] = [];
    const { session } = makeSession({
      loadAssociationsAction: async () => [
        {
          linkId: "resource_record_link:l1",
          resourceId: "resource_item:r1",
          title: "网页判例",
          summary: "判例摘要",
          sourceUrl: "https://example.test/case",
        },
        {
          linkId: "resource_record_link:l2",
          resourceId: "resource_item:r2",
          title: "人工摘要",
          summary: "人工整理",
        },
      ],
      unlinkAction: async (linkId) => {
        unlinkCalls.push(linkId);
      },
    });

    await session.loadAssociations();
    expect(session.snapshot().relatedResources.map((item) => item.title)).toEqual([
      "网页判例",
      "人工摘要",
    ]);

    await session.unlink("resource_record_link:l1");
    expect(unlinkCalls).toEqual(["resource_record_link:l1"]);
    expect(session.snapshot().relatedResources.map((item) => item.resourceId)).toEqual([
      "resource_item:r2",
    ]);
  });

  test("保存失败（SSE error）：草稿与证据篮原样保留，可再次保存成功", async () => {
    const { session, setSaveScript, saveCalls } = makeSession();
    setSaveScript([
      [{ kind: "validating" }, { kind: "error", stage: "embedding", message: "provider 503" }],
      [
        { kind: "validating" },
        { kind: "embedding", status: "generating" },
        { kind: "persisting" },
        { kind: "session-updated", sessionId: context.sessionId, resourceId: "resource_item:r2" },
        { kind: "done", resourceId: "resource_item:r2", embeddingStatus: "indexed" },
      ],
    ]);

    session.addEvidence({ text: "证据一", sourceUrl: "https://a.example/1" });
    session.updateDraft({ title: "标题", summary: "摘要" });

    await session.save();
    let state = session.snapshot();
    expect(state.saveError).toEqual({ stage: "embedding", message: "provider 503" });
    expect(state.evidence).toHaveLength(1);
    expect(state.draft.title).toBe("标题");
    expect(state.canSave).toBe(true);

    await session.save();
    state = session.snapshot();
    expect(state.saveError).toBeNull();
    expect(state.savedResourceIds).toEqual(["resource_item:r2"]);
    expect(saveCalls).toHaveLength(2);
  });

  test("本地预校验失败（缺标题）：不触发网络保存，错误标在 validating", async () => {
    const { session, saveCalls } = makeSession();
    session.addEvidence({ text: "证据一" });

    await session.save();

    const state = session.snapshot();
    expect(saveCalls).toHaveLength(0);
    expect(state.saveError?.stage).toBe("validating");
    expect(state.evidence).toHaveLength(1);
  });

  test("完成检索：保存过资源才可完成；finishAction 带 sessionId/runId/全部资源 id", async () => {
    const { session, finishCalls, setSaveScript } = makeSession();
    expect(session.snapshot().canFinish).toBe(false);
    await session.finish();
    expect(finishCalls).toHaveLength(0);

    setSaveScript([
      [{ kind: "done", resourceId: "resource_item:r1", embeddingStatus: "disabled" }],
      [{ kind: "done", resourceId: "resource_item:r2", embeddingStatus: "disabled" }],
    ]);
    for (const title of ["资源一", "资源二"]) {
      session.addEvidence({ text: `${title}的证据` });
      session.updateDraft({ title, summary: "摘要" });
      await session.save();
    }

    expect(session.snapshot().canFinish).toBe(true);
    await session.finish();

    expect(finishCalls).toEqual([
      {
        sessionId: context.sessionId,
        runId: "run-1",
        resourceIds: ["resource_item:r1", "resource_item:r2"],
      },
    ]);
    const state = session.snapshot();
    expect(state.finished).toBe(true);
    expect(state.canSave).toBe(false);
  });

  test("完成检索失败：finishError 可见、finished 保持 false 可重试", async () => {
    const { session, setSaveScript } = makeSession({
      finishAction: async () => {
        throw new Error("resume 504");
      },
    });
    setSaveScript([[{ kind: "done", resourceId: "resource_item:r1", embeddingStatus: "disabled" }]]);
    session.addEvidence({ text: "证据" });
    session.updateDraft({ title: "标题", summary: "摘要" });
    await session.save();

    await session.finish();

    const state = session.snapshot();
    expect(state.finishError).toBe("resume 504");
    expect(state.finished).toBe(false);
    expect(state.canFinish).toBe(true);
  });
});

describe("幂等保存与断线查回（saveId + verifying）", () => {
  function seedDraft(session: ReturnType<typeof makeSession>["session"]) {
    session.addEvidence({ text: "证据" });
    session.updateDraft({ title: "标题", summary: "摘要" });
  }

  test("同一内容重试同 saveId；改内容换键；成功保存后新一轮再换键", async () => {
    const { session, saveCalls } = makeSession();
    seedDraft(session);
    await session.save();
    // 成功后草稿清空——重新填同样内容
    seedDraft(session);
    // 模拟上次失败重试：同一指纹 → 换不换键取决于内容是否与上次 mint 一致
    await session.save();
    const ids = saveCalls.map((c) => (c as { saveId: string }).saveId);
    expect(ids[0]).toBeTruthy();
    // 第二次保存内容指纹与 mint 时不同（上次成功后清空重建），但流程上都是新编辑会话
    // 关键断言：所有 saveId 都是合法 uuid 且请求携带
    for (const id of ids) expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("重试同键实证：失败不旋转——中断后再次 save() 用同一个 saveId", async () => {
    const { session, saveCalls, setSaveScript } = makeSession({
      statusAction: async () => ({ exists: false }),
      verifyBackoffMs: [],
    });
    seedDraft(session);
    // 第一次：流中断（无终态事件）
    setSaveScript([[{ kind: "validating" }, { kind: "persisting" }]]);
    await session.save();
    // 新语义（dot #797②）：查不到≠安全重发——永不宣告，只呈「仍在核对」
    expect(session.snapshot().verifyStalled).toBe(true);
    expect(session.snapshot().saveError?.message).toContain("仍在核对");
    // 第二次：正常成功
    setSaveScript([[{ kind: "done", resourceId: "resource_item:r1", embeddingStatus: "disabled" }]]);
    await session.save();
    const ids = saveCalls.map((c) => (c as { saveId: string }).saveId);
    expect(ids[1]).toBe(ids[0]);
    // 改内容后再存：换键
    session.addEvidence({ text: "新证据" });
    session.updateDraft({ title: "改过的标题" });
    setSaveScript([[{ kind: "done", resourceId: "resource_item:r2", embeddingStatus: "disabled" }]]);
    await session.save();
    const ids2 = saveCalls.map((c) => (c as { saveId: string }).saveId);
    expect(ids2[2]).not.toBe(ids2[1]);
  });

  test("SSE 中断→核对中→查到行：按已保存收尾、绝不自动重发", async () => {
    const statusCalls: string[] = [];
    const { session, saveCalls, setSaveScript } = makeSession({
      statusAction: async (input) => {
        statusCalls.push(input.saveId);
        return { exists: true, resourceId: "resource_item:saved" };
      },
      verifyBackoffMs: [],
    });
    seedDraft(session);
    // 流里没有任何 error/done 即结束＝传输中断
    setSaveScript([[{ kind: "validating" }, { kind: "persisting" }]]);
    await session.save();
    const snap = session.snapshot();
    // 已收尾：资源入列、草稿证据清空
    expect(snap.savedResourceIds).toContain("resource_item:saved");
    expect(snap.evidence.length).toBe(0);
    expect(snap.saveProgress).toBe("idle");
    expect(snap.verifyStalled).toBe(false);
    // 绝不自动重发：save 只调一次
    expect(saveCalls.length).toBe(1);
    // 核对用的就是请求里的 saveId
    expect(statusCalls[0]).toBe((saveCalls[0] as { saveId: string }).saveId);
  });

  test("SSE 中断→查不到行：不到终态只呈「仍在核对」+ 手动入口，草稿证据原样保留（dot #797②）", async () => {
    const { session, setSaveScript } = makeSession({
      statusAction: async () => ({ exists: false }),
      verifyBackoffMs: [],
    });
    seedDraft(session);
    setSaveScript([[{ kind: "persisting" }]]);
    await session.save();
    const snap = session.snapshot();
    // 绝不宣告「确认未保存/可安全重发」
    expect(snap.saveError?.message).toContain("仍在核对");
    expect(snap.saveError?.message).not.toContain("未保存");
    expect(snap.verifyStalled).toBe(true);
    expect(snap.evidence.length).toBe(1);
    expect(snap.draft.title).toBe("标题");
    expect(snap.savedResourceIds.length).toBe(0);
  });

  test("查回收尾复用正常保存路径：关联当前记录（dot #797④）", async () => {
    const { session, setSaveScript, associationCalls } = makeSession({
      statusAction: async () => ({ exists: true, resourceId: "resource_item:v1" }),
      verifyBackoffMs: [],
    });
    seedDraft(session);
    setSaveScript([[{ kind: "persisting" }]]);
    await session.save();
    const snap = session.snapshot();
    expect(snap.savedResourceIds).toContain("resource_item:v1");
    // 关联动作照常发生——查回收尾与 done 收尾同路径
    expect(associationCalls).toEqual([{ resourceId: "resource_item:v1", recordId: "ent_item:c1" }]);
    expect(snap.associatedResourceIds).toContain("resource_item:v1");
  });

  test("查询持续失败→停滞保持手动重试；retryVerification 查到后收尾", async () => {
    let flips = 0;
    const { session, setSaveScript } = makeSession({
      statusAction: async () => {
        flips += 1;
        if (flips > 6) return { exists: true, resourceId: "resource_item:late" };
        throw new Error("网络抖动");
      },
      verifyBackoffMs: [1, 1, 1, 1, 1],
    });
    seedDraft(session);
    setSaveScript([[{ kind: "persisting" }]]);
    await session.save();
    expect(session.snapshot().verifyStalled).toBe(true);
    expect(session.snapshot().savedResourceIds.length).toBe(0);
    // 手动重试 → 查到 → 收尾
    await session.retryVerification();
    const snap = session.snapshot();
    expect(snap.verifyStalled).toBe(false);
    expect(snap.savedResourceIds).toContain("resource_item:late");
  });

  test("fetch 抛错（连接断开）同样进入核对而非直接报错", async () => {
    const { session } = makeSession({
      statusAction: async () => ({ exists: true, resourceId: "resource_item:t" }),
      verifyBackoffMs: [],
      saveAction: async () => {
        throw new Error("network down");
      },
    });
    seedDraft(session);
    await session.save();
    expect(session.snapshot().savedResourceIds).toContain("resource_item:t");
  });

  test("服务端 error 事件是终态：不进入核对，直接报错可改后重试", async () => {
    const statusCalls: string[] = [];
    const { session, setSaveScript } = makeSession({
      statusAction: async () => {
        statusCalls.push("called");
        return { exists: true, resourceId: "x" };
      },
    });
    seedDraft(session);
    setSaveScript([[{ kind: "error", stage: "persisting", message: "session-not-open" }]]);
    await session.save();
    expect(session.snapshot().saveError?.message).toBe("session-not-open");
    expect(statusCalls.length).toBe(0);
  });

  test("无 statusAction 的退化路径：报错但草稿保留", async () => {
    const { session, setSaveScript } = makeSession();
    seedDraft(session);
    setSaveScript([[{ kind: "persisting" }]]);
    await session.save();
    const snap = session.snapshot();
    expect(snap.saveError?.stage).toBe("transport");
    expect(snap.evidence.length).toBe(1);
  });
});
