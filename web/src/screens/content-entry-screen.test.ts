import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const screen = readFileSync(new URL("./ContentEntryScreen.svelte", import.meta.url), "utf8");

test("内容检索进行中显示加载提示，不把初始总数作为结果", () => {
  expect(screen).toContain('disabled={busy}>{busy ? "检索中…" : "检索"}');
  expect(screen).toMatch(
    /\{:else if busy\}\s*<p role="status">正在检索授权内容…<\/p>\s*\{:else if results\.length === 0 && semanticHits\.length === 0\}\s*<p role="status">没有符合条件的授权内容。<\/p>[\s\S]*?\{:else\}\s*<p role="status">授权范围内共 \{total\} 条结果。<\/p>/u,
  );
});
