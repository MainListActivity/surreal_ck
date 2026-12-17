import { createDefaultAiContextSnapshot, type AiChatMessage } from "@surreal-ck/shared";
import { expect, test } from "bun:test";
import { aiProgressMessage, aiReplyText, aiRuntimeMessage, aiTemplateTask } from "./ai";
import { aiEn } from "./ai.en";
import { aiZh } from "./ai.zh";

test("AI 抽屉使用可访问的语言标签和带参数的状态文案", async () => {
  const source = await Bun.file(new URL("../../components/AiDrawer.svelte", import.meta.url)).text();
  expect(source).toContain('class="ai-drawer" lang={localeTag($aiCatalog.language)} aria-label={copy.title}');
  expect(source).toContain("aria-label={copy.close}");
  expect(source).toContain("onclick={() => void session.retryStream()}");
  expect(source).toContain("{copy.reconnectingStream}");
  expect(aiEn.title).toBe("Ask Jiji");
  expect(aiZh.title).toBe("问问吉吉");
  expect(aiEn.confirmFields(1)).toBe("Confirm write (1 field)");
  expect(aiEn.confirmFields(2)).toBe("Confirm write (2 fields)");
});

test("首次检索被拦截也不假定存在旧答案；账本不展示内部备注和周期标识", async () => {
  const source = await Bun.file(new URL("../../components/AiDrawer.svelte", import.meta.url)).text();
  expect(source).not.toContain("entry.note");
  expect(source).not.toContain("notice.message");
  expect(source).toContain("{copy.ledgerHint}");
  expect(aiZh.runtimeMessage.authorizationChanged).toContain("确认资料授权");
  expect(aiZh.runtimeMessage.authorizationChanged).not.toContain("旧答案");
  expect(aiEn.runtimeMessage.authorizationChanged).not.toContain("old answer");
  expect(aiZh.creditNotice(80)).toBe("AI 额度用量已达 80%");
  expect(aiEn.creditNotice(100)).toBe("AI credit usage reached 100%");
  expect(aiZh.ledgerKind.expire).toBe("预留超时返还");
});

test("应用错误和进度标签可翻译，但保留工具标识和用户任务", () => {
  expect(aiRuntimeMessage(aiZh.runtimeMessage.forbidden, aiEn, aiEn.sendProblem)).toBe(aiEn.runtimeMessage.forbidden);
  expect(aiRuntimeMessage(aiZh.runtimeMessage.streamRetryExhausted, aiEn, aiEn.sendProblem)).toBe(aiEn.runtimeMessage.streamRetryExhausted);
  expect(aiProgressMessage({ kind: "tool-call", toolId: "searchRecord", runId: "run" }, aiEn)).toBe("Running searchRecord…");
  expect(aiProgressMessage({ kind: "agent-step", agentName: "rowAnalysisAgent", taskText: "巡检规程", runId: "run" }, aiEn)).toBe("rowAnalysisAgent: 巡检规程");
});

test("切换界面语言只重新渲染状态，历史答复和引文原样保留", () => {
  const recorded: AiChatMessage = {
    id: "history", role: "assistant", content: "历史答复 [1]",
    createdAt: "2026-12-05T00:00:00Z", context: createDefaultAiContextSnapshot(),
    citations: [{ index: 1, resourceId: "law:test", title: "民法典", evidence: [{ order: 0, text: "原文。" }] }],
  };
  expect(aiReplyText(recorded, aiEn)).toBe(recorded.content);
  expect(aiReplyText(recorded, aiZh)).toBe(recorded.content);
  const reply: AiChatMessage = {
    ...recorded,
    replyParts: [{ code: "modelAnalysis" }, recorded.content, { code: "partialCoverage", scanned: 3, total: 9 }],
  };
  expect(aiReplyText(reply, aiEn)).toBe("AI analysis\n\n历史答复 [1]\n\nPartial result. The total covers 3 of 9 records.");
  expect(aiReplyText(reply, aiZh)).toContain("历史答复 [1]");
  expect(reply.citations).toEqual(recorded.citations);
});

test("内置模板快捷任务在英文中翻译标签和任务，中文与模板包原文一致", async () => {
  const sql = await Bun.file(new URL("../../../../shared/sql/template-packs/bankruptcy-claims.surql", import.meta.url)).text();
  for (const [key, task] of Object.entries(aiZh.templateTasks)) {
    expect(sql).toContain(`key: "${key}",\n        label: "${task.label}",\n        task_text: "${task.taskText}",`);
  }
  const creditor = { key: "creditor-claim-summary", ...aiZh.templateTasks["creditor-claim-summary"], sheetKeys: ["creditors"], risk: "query" as const };
  expect(aiTemplateTask(creditor, aiEn)).toEqual({ ...creditor, ...aiEn.templateTasks["creditor-claim-summary"] });
  expect(aiTemplateTask(creditor, aiEn).label).toBe("Summarize by creditor");
  expect(aiTemplateTask(creditor, aiZh)).toEqual(creditor);
  const customPrompt = { ...creditor, taskText: "用中文回答，保留引文 “Original text”" };
  expect(aiTemplateTask(customPrompt, aiEn)).toEqual({
    ...customPrompt, label: aiEn.templateTasks["creditor-claim-summary"].label,
  });
  const customized = { ...creditor, label: "自定义汇总" };
  expect(aiTemplateTask(customized, aiEn)).toEqual(customized);
  const custom = { key: "custom", label: "汇总", taskText: "汇总当前数据" };
  expect(aiTemplateTask(custom, aiEn)).toEqual(custom);
});

test("英文进度提示与反馈入口不重复、不生硬", async () => {
  expect(aiProgressMessage({ kind: "routing" }, aiEn)).toBe("Thinking…");
  expect(aiProgressMessage({ kind: "routing" }, aiZh)).toBe("路由中…");
  expect(aiEn.feedbackToggle).not.toBe(aiEn.feedback);
  expect(aiZh.feedbackToggle).toBe("提意见");
  const source = await Bun.file(new URL("../../components/AiDrawer.svelte", import.meta.url)).text();
  expect(source).toContain(">{copy.feedbackToggle}</button>");
  expect(source).toContain("aiTemplateTask(action.task, copy)");
});
