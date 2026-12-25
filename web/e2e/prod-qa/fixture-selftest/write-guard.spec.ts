// 写入保护：目标不对必须失败，不能跳过，也不能留在登录后恢复的工作区里继续写。
import { readdirSync, readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { skipUnlessWrite } from "../helpers/session";
import { enterWritableWorkspace } from "../helpers/workspace";

const base = "https://write-guard.invalid";
const saved = { ...process.env };
function configure(slug: string | undefined, write = "1") {
  process.env.QA_BASE_URL = base;
  process.env.QA_ENABLE_WRITE = write;
  if (slug === undefined) delete process.env.QA_WORKSPACE_SLUG;
  else process.env.QA_WORKSPACE_SLUG = slug;
}
test.afterEach(() => {
  for (const key of ["QA_BASE_URL", "QA_ENABLE_WRITE", "QA_WORKSPACE_SLUG"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

for (const [slug, reason] of [
  ["qa-synth-monitor", "PROTECTED"], [undefined, "NOT_SYNTHETIC"], ["customer-a", "NOT_SYNTHETIC"], ["QA-other", "NOT_SYNTHETIC"],
] as const) {
  test(`写入保护：${slug ?? "未配置"} 在登录前被拒`, () => {
    configure(slug);
    expect(() => skipUnlessWrite()).toThrow(`QA_WRITE_BLOCKED_${reason}`);
  });
}

test("写入保护：合成工作区放行", () => {
  configure("qa-write-fixture");
  skipUnlessWrite();
});

async function serve(page: Page, script = "") {
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<body>${script}</body>` }));
}

test("写入保护：落在指定工作区才继续", async ({ page }) => {
  configure("qa-write-fixture");
  await serve(page);
  await enterWritableWorkspace(page);
  expect(new URL(page.url()).pathname).toBe("/w/qa-write-fixture");
});

test("写入保护：应用改道到别的工作区即失败", async ({ page }) => {
  configure("qa-write-fixture");
  await serve(page, `<script>setTimeout(() => history.replaceState(null, "", "/w/qa-synth-monitor"), 500)</script>`);
  await expect(enterWritableWorkspace(page)).rejects.toThrow("QA_WRITE_BLOCKED_OUTSIDE_CONFIGURED_WORKSPACE");
});

test("写入保护：每个写入类用例都确认工作区", () => {
  for (const dir of ["items", "manual"]) {
    const root = new URL(`../${dir}/`, import.meta.url);
    for (const file of readdirSync(root)) {
      const source = readFileSync(new URL(file, root), "utf8");
      if (source.includes("skipUnlessWrite()")) expect(source, file).toContain("await enterWritableWorkspace(");
    }
  }
});

test("成组运行不跑花钱的项", async () => {
  for (const [file, item] of [
    ["ai-silent-period", "ai-silent-period"], ["ai-proposal-cards", "ai-proposal-cards"], ["reconnect-resume-511", "reconnect-resume-511"],
    ["trial-single-use-550", "trial-single-use-550"], ["transcription-quota-551", "transcription-quota-551"],
    ["ver-vo-579", "ver-vo-579"], ["claims-vertical-573", "claims-hints"],
  ]) {
    const source = readFileSync(new URL(`../items/${file}.spec.ts`, import.meta.url), "utf8");
    expect(source, file).toContain(`skipUnlessSelected("${item}")`);
  }
});
