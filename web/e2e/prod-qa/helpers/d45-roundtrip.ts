import type { Page, Response } from "@playwright/test";

function fail(category: string): never { throw new Error("D45_" + category); }
type Allowed = { slug: string; name: string };

// 不从票据、storage、响应头或换票响应体读信息。验证的都是浏览器实际行为。
export async function workspaceRoundtrip(page: Page, first?: string, second?: string, report: (marker: string) => void = console.log) {
  if (!first || !second || first === second) fail("BLOCKED_CONFIGURE_TWO_QA_WORKSPACES");
  if (!/^(?:qa|kit)-d45-[a-z0-9-]{1,40}$/.test(second)) fail("BLOCKED_SECOND_NOT_SYNTHETIC");
  let origin: string;
  const initial = () => decodeURIComponent(new URL(page.url()).pathname.split("/")[2] ?? "");
  const endpoint = (r: Response, path: string, method: string) =>
    r.url() === origin + path && r.request().method() === method;
  const panel = page.locator(".workspace-switcher-panel.open");
  const trigger = page.locator("button.workspace-name");
  type Direction = "START" | "OUTBOUND" | "RETURN" | "FALLBACK";
  type Stage = "CLICK" | "TOKEN" | "ROUTE" | "PANEL_OPEN" | "PANEL_SELECTED" | "PANEL_CLOSE" | "CONNECTION" | "TRIGGER" | "INITIAL_ROUTE" | "RELOAD" | "MEMBERSHIP_WAIT" | "MEMBERSHIP_STATUS" | "MEMBERSHIP_PARSE" | "MEMBERSHIP_SHAPE";
  type Outcome = "FAILED" | "REJECTED" | "TIMEOUT" | "CLOSED" | "CLOSING" | "UNKNOWN";
  class StageFailure extends Error {
    constructor(marker: string, readonly observation?: string) { super(marker); }
  }
  const observeConnection = () => page.locator(".workspace-switcher-panel .conn").evaluateAll(nodes => {
    const value = nodes.length === 1 ? nodes[0].getAttribute("data-state") : null;
    return value === "open" ? "OPEN" : value === "closing" ? "CLOSING" : value === "closed" ? "CLOSED" : "UNKNOWN";
  }).catch(() => "UNKNOWN" as const);
  const emit = (marker: string) => { try { report(marker); } catch { /* A broken sink must not alter recovery. */ } };
  const reportFailure = (failure: StageFailure) => {
    emit(failure.message);
    if (failure.observation) emit(failure.observation);
  };
  const fault = (d: Direction, stage: Stage, outcome: Outcome): never => {
    throw new StageFailure("D45_" + d + "_" + stage + "_" + outcome);
  };
  const step = async <T>(d: Direction, stage: Stage, run: () => Promise<T>): Promise<T> => {
    try { return await run(); } catch (e) { if (e instanceof StageFailure) throw e; return fault(d, stage, "FAILED"); }
  };
  type Phase = "BEFORE_CLICK" | "AFTER_ROUTE";
  const open = async (d: Direction, ws: Allowed, phase: Phase) => {
    await step(d, "PANEL_OPEN", async () => {
      if (!(await panel.count())) await trigger.click({ timeout: 7_000 });
      await panel.waitFor({ state: "visible", timeout: 7_000 });
    });
    try {
      await panel.locator('button.workspace-row[aria-current="true"]').waitFor({ timeout: 10_000 });
    } catch { await panelFailure(d, ws, phase); }
  };
  const rowFor = (ws: Allowed) => {
    const literal = ws.name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return panel.locator("button.workspace-row").filter({ has: page.locator(".workspace-meta strong, strong")
      .filter({ hasText: new RegExp("^" + literal + "$") }) });
  };

  let pair: Allowed[] = [];
  // Inspect the mounted panel, even if it closed. Return fixed symbols, never DOM text.
  async function panelFailure(d: Direction, ws: Allowed, phase: Phase): Promise<never> {
    emit("D45_" + d + "_PANEL_PHASE_" + phase);
    const other = pair.find(w => w.slug !== ws.slug);
    const metrics = await page.locator(".workspace-switcher-panel").evaluateAll((panels, names) => {
      if (panels.length !== 1) return [panels.length ? "STATE_AMBIGUOUS" : "STATE_MISSING"];
      const node = panels[0], rows = Array.from(node.querySelectorAll("button.workspace-row"));
      const matches = (r: Element, name: string | null) => name !== null &&
        Array.from(r.querySelectorAll("strong")).some(el => el.textContent?.trim() === name);
      const selected = rows.filter(r => r.getAttribute("aria-current") === "true");
      const bucket = (n: number) => n === 0 ? "ZERO" : n === 1 ? "ONE" : "TWO_PLUS";
      return [ node.classList.contains("open") ? "STATE_OPEN" : "STATE_CLOSED",
        "ROWS_" + bucket(rows.length), "TARGET_ROWS_" + bucket(rows.filter(r => matches(r, names.target)).length),
        "SELECTED_" + bucket(selected.length), "RELATION_" + (selected.length === 0 ? "NONE" :
          selected.length > 1 ? "AMBIGUOUS" : matches(selected[0], names.target) ? "TARGET" :
          matches(selected[0], names.other) ? "OTHER_DESIGNATED" : "NEITHER") ];
    }, {target: ws.name.trim(), other: other?.name.trim() ?? null}).catch(() => ["SNAPSHOT_UNAVAILABLE"]);
    for (const code of metrics) emit("D45_" + d + "_PANEL_" + code);
    return fault(d, "PANEL_SELECTED", "FAILED");
  }

  const waitRoute = async (d: Direction, ws: Allowed) => {
    try {
      await page.waitForURL(u => u.origin === origin && u.pathname.split("/")[1] === "w"
        && decodeURIComponent(u.pathname.split("/")[2] ?? "") === ws.slug, { timeout: 12_000 });
    } catch {
      // A snapshot, not an inference about why navigation failed.
      throw new StageFailure("D45_" + d + "_ROUTE_FAILED", "D45_" + d + "_ROUTE_CONNECTION_" + await observeConnection());
    }
  };
  async function assertSelected(d: Direction, ws: Allowed, checkRoute = true) {
    if (checkRoute) await waitRoute(d, ws);
    await open(d, ws, "AFTER_ROUTE");
    const row = rowFor(ws);
    try {
      if (await row.count() !== 1 || await row.getAttribute("aria-current", { timeout: 2_000 }) !== "true") throw new Error();
    } catch { await panelFailure(d, ws, "AFTER_ROUTE"); }
    try {
      await panel.locator('.conn[data-state="open"]').waitFor({ timeout: 8_000 });
    } catch {
      // Only project closed/closing at the browser boundary; no arbitrary DOM value leaves it.
      const state = await panel.locator(".conn").evaluateAll(nodes => {
        const value = nodes.length === 1 ? nodes[0].getAttribute("data-state") : null;
        return value === "closing" ? "CLOSING" : value === "closed" ? "CLOSED" : "UNKNOWN";
      }).catch(() => "UNKNOWN" as const);
      fault(d, "CONNECTION", state);
    }
  }

  async function choose(d: Direction, ws: Allowed) {
    await open(d, ws, "BEFORE_CLICK");
    const row = rowFor(ws);
    await step(d, "CLICK", async () => {
      if (await row.count() !== 1 || await row.getAttribute("aria-current", { timeout: 2_000 }) === "true") fault(d, "CLICK", "FAILED");
    });
    // Arm before click, without allowing a late waiter rejection to hide a click failure.
    const response = page.waitForResponse(r => endpoint(r, "/api/session/switch-workspace", "POST")
      && r.request().postDataJSON()?.workspaceSlug === ws.slug, { timeout: 15_000 }).catch(() => null);
    await step(d, "CLICK", () => row.click({ timeout: 7_000 }));
    const result = await response;
    if (!result) return fault(d, "TOKEN", "TIMEOUT");
    if (result.status() !== 200) fault(d, "TOKEN", "REJECTED");
    await waitRoute(d, ws);
    await step(d, "PANEL_CLOSE", () => panel.waitFor({ state: "detached", timeout: 12_000 }));
    await assertSelected(d, ws, false);
  }

  let original: Allowed | undefined, attempted = false;
  let active: Direction = "START";
  try {
    await step("START", "TRIGGER", () => trigger.waitFor({ timeout: 15_000 }));
    const [url, start] = await step("START", "INITIAL_ROUTE", async () => [new URL(page.url()), initial()] as const);
    origin = url.origin;
    if (!url.pathname.startsWith("/w/") || ![first, second].includes(start)) fail("BLOCKED_START_OUTSIDE_QA_PAIR");
    // Arm listener first. A failed navigation/status rejects immediately rather than
    // waiting for membership timeout or replacing the first failure with a sibling.
    const [response] = await Promise.all([
      step("START", "MEMBERSHIP_WAIT", () => page.waitForResponse(r => endpoint(r, "/api/session/workspaces", "GET"), { timeout: 15_000 })),
      step("START", "RELOAD", async () => {
        const r = await page.reload({ waitUntil: "domcontentloaded", timeout: 12_000 });
        if (!r) fault("START", "RELOAD", "FAILED");
        if (r!.status() >= 400) fault("START", "RELOAD", "REJECTED");
      }),
    ]);
    if (response.status() !== 200) fault("START", "MEMBERSHIP_STATUS", "REJECTED");
    const payload: unknown = await step("START", "MEMBERSHIP_PARSE", () => response.json());
    const list = await step("START", "MEMBERSHIP_SHAPE", async () => {
      const items: unknown = (payload as { workspaces?: unknown } | null)?.workspaces;
      if (!Array.isArray(items) || !items.every(w => w && typeof w.slug === "string" && typeof w.name === "string")) {
        throw new Error();
      }
      return items as Allowed[];
    });
    const lookup = (slug: string): Allowed => {
      const matches = list.filter(ws => ws?.slug === slug);
      if (!matches.length) fail("BLOCKED_QA_SECOND_MEMBERSHIP_OR_PAIR_MISSING");
      if (matches.length !== 1 || typeof matches[0].name !== "string" || !matches[0].name.trim()
        || list.filter(ws => ws?.name?.trim() === matches[0].name.trim()).length !== 1) fail("BLOCKED_AMBIGUOUS_QA_FIXTURE");
      return { slug, name: matches[0].name };
    };
    original = lookup(start);
    const other = lookup(original.slug === first ? second : first);
    pair = [original, other];
    await assertSelected("START", original);
    attempted = true;
    active = "OUTBOUND";
    await choose("OUTBOUND", other);
    active = "RETURN";
    await choose("RETURN", original);
    attempted = false;
  } catch (error) {
    // Emit the primary stage BEFORE recovery so failure/timeout of the fallback cannot replace it.
    if (error instanceof StageFailure) reportFailure(error);
    else if (!(error instanceof Error && /^D45_BLOCKED_[A-Z_]+$/.test(error.message))) emit("D45_" + active + "_UNCLASSIFIED");
    if (attempted && original) {
      try {
        await step("FALLBACK", "ROUTE", () => page.goto(new URL("/w/" + encodeURIComponent(original!.slug), origin).href,
          { waitUntil: "domcontentloaded", timeout: 12_000 }));
        await assertSelected("FALLBACK", original);
        emit("D45_FALLBACK_VERIFIED");
      } catch (fallback) {
        if (fallback instanceof StageFailure) reportFailure(fallback);
        else emit("D45_FALLBACK_UNCLASSIFIED");
        fail("FAILED_RETURN_TO_ORIGINAL_UNCONFIRMED");
      }
    }
    if (error instanceof StageFailure) throw error;
    if (error instanceof Error && /^D45_BLOCKED_[A-Z_]+$/.test(error.message)) throw error;
    fail("BROWSER_ASSERTION_FAILED");
  }
}
