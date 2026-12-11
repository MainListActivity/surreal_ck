/**
 * dot 退回项①的真实挂载行为测试（非源码契约）：
 * 用 svelte compiler 现场编译 .svelte.ts rune 模块与挂载 harness，
 * happy-dom 提供真实 DOM——验证「恢复未完成时捕获不动作、
 * 恢复落地后输入确实触发捕获」（普通 let 标志时该链静默死亡）。
 */
import { beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { compile, compileModule } from "svelte/compiler";
import { Window } from "happy-dom";

const window = new Window();
for (const key of ["document", "Node", "HTMLElement", "Event", "CustomEvent", "Text", "Comment", "DocumentFragment"]) {
  (globalThis as Record<string, unknown>)[key] = (window as unknown as Record<string, unknown>)[key];
}
// sessionStorage 必须是 harness window 的——happy-dom window 自带
(globalThis as Record<string, unknown>).window = window;

async function flush() {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

import { fileURLToPath } from "node:url";
const BUILD_DIR = fileURLToPath(new URL("./", import.meta.url));
mkdirSync(BUILD_DIR, { recursive: true });

function buildRuneModule(rel: string, out: string) {
  const ts = readFileSync(new URL(rel, import.meta.url), "utf8");
  // svelte compiler 不剥 TS 类型——先用 Bun transpiler 去类型再 compileModule。
  const src = new Bun.Transpiler({ loader: "ts" }).transformSync(ts);
  const compiled = compileModule(src, { filename: rel, generate: "client", dev: false });
  writeFileSync(out, compiled.js.code);
}

const HARNESS = `
<script>
  import { watchFormDrafts } from "./.build-form-capture.mjs";
  let { sheetId, restored } = $props();
  let draft = $state({});
  watchFormDrafts({
    sheetId: () => sheetId,
    values: () => draft,
    restored: () => restored,
    pagePath: () => "/forms",
  });
  export function type_(key, value) { draft = { ...draft, [key]: value }; }
</script>
`;

async function mountHarness(props: Record<string, unknown>) {
  buildRuneModule("./form-session-draft.svelte.ts", `${BUILD_DIR}.build-form-capture.mjs`);
  const compiled = compile(HARNESS, { filename: "Harness.svelte", generate: "client", dev: false });
  writeFileSync(`${BUILD_DIR}.build-harness.mjs`, compiled.js.code);
  // bun 把 "svelte" 解到 server 入口——client mount 必须走文件 URL 直达 client 构建。
  const { createRequire } = await import("node:module");
  const clientEntry = createRequire(import.meta.url).resolve("svelte/package.json").replace(/package\.json$/, "src/index-client.js");
  const { mount, flushSync } = await import("file://" + clientEntry);
  const harness = await import(`${BUILD_DIR}.build-harness.mjs`);
  const target = window.document.createElement("div");
  window.document.body.appendChild(target);
  const component = mount(harness.default, { target, props });
  flushSync();
  return { component, flushSync };
}

beforeEach(() => {
  window.sessionStorage.clear();
});

test("真实挂载：恢复未完成时空表单不销毁存量草稿；恢复落地后输入确实写草稿（dot①）", async () => {
  const { configureSessionDrafts, saveDraft, loadDrafts } = await import("../../../lib/session-draft");
  configureSessionDrafts("user-a", "ws_a");
  // 上一会话留下的草稿
  saveDraft({ kind: "form-field", key: "sheet/sheet-1", label: "l", value: { sheetId: "sheet-1", values: { title: "旧" } }, pagePath: "/forms" });

  // 恢复未完成（restored=false）挂载——捕获 effect 首跑提前返回
  const { component, flushSync } = await mountHarness({ sheetId: "sheet-1", restored: false });
  await flush();
  // 存量草稿必须还在——空表单的 removeDraft 不得抢跑
  expect(loadDrafts("form-field").length).toBe(1);

  // 恢复未完成期间输入也不写
  component.type_("title", "x");
  flushSync();
  await flush();
  expect(loadDrafts("form-field")[0]?.value).toMatchObject({ values: { title: "旧" } });

  // 恢复落地（$state 翻牌）——effect 必须因响应式订阅重跑；随后输入立即被捕获
  const { component: live, flushSync: flush2 } = await mountHarness({ sheetId: "sheet-1", restored: true });
  live.type_("title", "新输入");
  flush2();
  await flush();
  const entries = loadDrafts("form-field");
  const hit = entries.find((e) => (e.value as { values?: Record<string, unknown> }).values?.title === "新输入");
  expect(hit).toBeTruthy();
  expect((hit!.value as { values: Record<string, unknown> }).values.title).toBe("新输入");
});
