import type { Page, Response } from "@playwright/test";

function fail(category: string): never { throw new Error("D45_" + category); }
type Allowed = { slug: string; name: string };

// 不从票据、storage、响应头或换票响应体读信息。验证的都是浏览器实际行为。
export async function workspaceRoundtrip(page: Page, first?: string, second?: string) {
  if (!first || !second || first === second) fail("BLOCKED_CONFIGURE_TWO_QA_WORKSPACES");
  if (!/^(?:qa|kit)-d45-[a-z0-9-]{1,40}$/.test(second)) fail("BLOCKED_SECOND_NOT_SYNTHETIC");
  const origin = new URL(page.url()).origin;
  const initial = () => decodeURIComponent(new URL(page.url()).pathname.split("/")[2] ?? "");
  const endpoint = (r: Response, path: string, method: string) =>
    r.url() === origin + path && r.request().method() === method;
  const panel = page.locator(".workspace-switcher-panel.open");
  const trigger = page.locator("button.workspace-name");
  const open = async () => {
    if (!(await panel.count())) await trigger.click({ timeout: 7_000 });
    await panel.locator('button.workspace-row[aria-current="true"]').waitFor({ timeout: 10_000 });
  };
  const rowFor = (ws: Allowed) => {
    const literal = ws.name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return panel.locator("button.workspace-row").filter({ has: page.locator(".workspace-meta strong, strong")
      .filter({ hasText: new RegExp("^" + literal + "$") }) });
  };

  async function assertSelected(ws: Allowed) {
    await page.waitForURL(u => u.origin === origin && u.pathname.split("/")[1] === "w"
      && decodeURIComponent(u.pathname.split("/")[2] ?? "") === ws.slug, { timeout: 12_000 });
    await open();
    const row = rowFor(ws);
    if (await row.count() !== 1 || await row.getAttribute("aria-current") !== "true") fail("SELECTION_MISMATCH");
    await panel.locator('.conn[data-state="open"]').waitFor({ timeout: 8_000 });
  }

  async function choose(ws: Allowed) {
    await open();
    const row = rowFor(ws);
    if (await row.count() !== 1) fail("AMBIGUOUS_ROW");
    if (await row.getAttribute("aria-current") === "true") fail("NO_CHANGE");
    const [result] = await Promise.all([
      page.waitForResponse(r => endpoint(r, "/api/session/switch-workspace", "POST")
        && r.request().postDataJSON()?.workspaceSlug === ws.slug, { timeout: 15_000 }),
      row.click(),
    ]);
    if (result.status() !== 200) fail("SWITCH_REJECTED");
    await panel.waitFor({ state: "detached", timeout: 12_000 });
    await assertSelected(ws);
  }

  let original: Allowed | undefined, attempted = false;
  try {
    await trigger.waitFor({ timeout: 15_000 });
    const start = initial();
    if (!new URL(page.url()).pathname.startsWith("/w/") || ![first, second].includes(start)) fail("BLOCKED_START_OUTSIDE_QA_PAIR");
    const [response] = await Promise.all([
      page.waitForResponse(r => endpoint(r, "/api/session/workspaces", "GET"), { timeout: 15_000 }),
      page.reload({ waitUntil: "domcontentloaded" }),
    ]);
    if (response.status() !== 200) fail("MEMBERSHIP_LOOKUP_FAILED");
    const list: unknown = (await response.json()).workspaces;
    if (!Array.isArray(list)) fail("MEMBERSHIP_LOOKUP_FAILED");
    const lookup = (slug: string): Allowed => {
      const matches = list.filter(ws => ws?.slug === slug);
      if (!matches.length) fail("BLOCKED_QA_SECOND_MEMBERSHIP_OR_PAIR_MISSING");
      if (matches.length !== 1 || typeof matches[0].name !== "string" || !matches[0].name.trim()
        || list.filter(ws => ws?.name?.trim() === matches[0].name.trim()).length !== 1) fail("BLOCKED_AMBIGUOUS_QA_FIXTURE");
      return { slug, name: matches[0].name };
    };
    original = lookup(start);
    const other = lookup(original.slug === first ? second : first);
    await assertSelected(original);
    attempted = true;
    await choose(other);
    await choose(original);
    attempted = false;
  } catch (error) {
    if (attempted && original) {
      // UI 仍可能在旧路由（例如换票后失败）；通过原工作区正常引导恢复合成会话。
      try {
        await page.goto(new URL("/w/" + encodeURIComponent(original.slug), origin).href, { waitUntil: "domcontentloaded" });
        await assertSelected(original);
      } catch { fail("FAILED_RETURN_TO_ORIGINAL_UNCONFIRMED"); }
    }
    // Playwright 通用错误可带完整 URL/DOM。公开 CI 仅输出固定类别。
    if (error instanceof Error && /^D45_[A-Z_]+$/.test(error.message)) throw error;
    fail("BROWSER_ASSERTION_FAILED");
  }
}
