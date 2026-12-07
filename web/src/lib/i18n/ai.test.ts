import { createDefaultAiContextSnapshot, type AiChatMessage } from "@surreal-ck/shared";
import { expect, test } from "bun:test";
import { aiProgressMessage, aiReplyText, aiRuntimeMessage } from "./ai";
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
