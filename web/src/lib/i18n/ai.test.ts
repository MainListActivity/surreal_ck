import { expect, test } from "bun:test";
import { aiProgressMessage, aiRuntimeMessage } from "./ai";
import { aiEn } from "./ai.en";
import { aiZh } from "./ai.zh";

test("AI 抽屉使用可访问的语言标签和带参数的状态文案", async () => {
  const source = await Bun.file(new URL("../../components/AiDrawer.svelte", import.meta.url)).text();
  expect(source).toContain('class="ai-drawer" lang={localeTag($aiCatalog.language)} aria-label={copy.title}');
  expect(source).toContain("aria-label={copy.close}");
  expect(aiEn.title).toBe("Ask Jiji");
  expect(aiZh.title).toBe("问问吉吉");
  expect(aiEn.confirmFields(1)).toBe("Confirm write (1 field)");
  expect(aiEn.confirmFields(2)).toBe("Confirm write (2 fields)");
});

test("应用错误和进度标签可翻译，但保留工具标识和用户任务", () => {
  expect(aiRuntimeMessage(aiZh.runtimeMessage.forbidden, aiEn, aiEn.sendProblem)).toBe(aiEn.runtimeMessage.forbidden);
  expect(aiProgressMessage(aiZh.callingTool("searchRecord"), aiEn)).toBe("Running searchRecord…");
  expect(aiProgressMessage("分析：巡检规程", aiEn)).toBe("分析：巡检规程");
});
