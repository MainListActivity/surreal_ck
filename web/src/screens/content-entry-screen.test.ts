import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { contentEn } from "../lib/i18n/content.en";
import { contentZh } from "../lib/i18n/content.zh";

const screen = readFileSync(new URL("./ContentEntryScreen.svelte", import.meta.url), "utf8");

test("内容检索进行中显示加载提示，不把初始总数作为结果", () => {
  expect(screen).toContain('disabled={busy}>{busy ? copy.searchPending : copy.search}');
  expect(screen).toMatch(
    /\{:else if busy\}\s*<p role="status">\{copy\.searching\}<\/p>\s*\{:else if results\.length === 0 && semanticHits\.length === 0\}\s*<p role="status">\{copy\.noMatches\}<\/p>[\s\S]*?\{:else\}\s*<p role="status">\{copy\.resultCount\(total\)\}<\/p>/u,
  );
  expect(contentZh.entry.searching).toBe("正在检索授权内容…");
  expect(contentEn.entry.searching).toBe("Searching authorized content…");
});
