import { expect, test, type Page } from "@playwright/test";
import { workspaceRoundtrip } from "../helpers/d45-roundtrip";

async function fixture(page: Page, second: boolean, rejectReturn = false, fault: "none" | "connection" | "route" | "double" | "empty" | "wrong" = "none") {
  const first = "qa-d45-first", other = "qa-d45-second";
  const rows = [{ slug: first, name: "A" }, ...(second ? [{ slug: other, name: "B" }] : [])];
  const switches: string[] = [];
  await page.route("**/*", async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (path === "/api/session/workspaces") return route.fulfill({ json: { workspaces: rows } });
    if (path === "/api/session/switch-workspace") {
      const { workspaceSlug } = req.postDataJSON();
      switches.push(workspaceSlug);
      return route.fulfill({ status: rejectReturn && workspaceSlug === first ? 403 : 200, json: {} });
    }
    if (!path.startsWith("/w/")) return route.abort();
    const fallback = fault === "double" && switches.length > 0;
    return route.fulfill({ contentType: "text/html", body: `<button class="workspace-name">Menu</button>
    <section class="workspace-switcher-panel" hidden><i class="conn" data-state="open">●</i><div></div></section>
    <script>const panel=document.querySelector("section"), trigger=document.querySelector(".workspace-name");
    trigger.onclick=()=>{panel.hidden=!panel.hidden;panel.classList.toggle("open",!panel.hidden)};
    let current=location.pathname.split("/")[2];fetch("/api/session/workspaces").then(r=>r.json()).then(({workspaces})=>{
      function render(){panel.querySelector("div").replaceChildren(...(current===${JSON.stringify(other)} && ${JSON.stringify(fault)}==="empty" ? [] : workspaces).map(w=>{
        const b=document.createElement("button");b.className="workspace-row";const n=document.createElement("strong");
        n.textContent=w.name;b.append(n);if(w.slug===(current===${JSON.stringify(other)} && ${JSON.stringify(fault)}==="wrong" ? ${JSON.stringify(first)} : current) && !${fallback})b.setAttribute("aria-current","true");
        b.onclick=async()=>{const r=await fetch("/api/session/switch-workspace",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({workspaceSlug:w.slug})});
          if(!r.ok)return; current=w.slug;if(${JSON.stringify(fault)}!=="route")history.pushState({}, "", "/w/"+current);
          if ((${JSON.stringify(fault)}==="connection" || ${JSON.stringify(fault)}==="double") && current===${JSON.stringify(other)})panel.querySelector(".conn").setAttribute("data-state","closing");
          trigger.click();render();};
        return b;}));}render();});</script>` });
  });
  await page.goto("http://fixture.invalid/w/" + first);
  return { first, other, switches };
}

test("D45 fixture: 两次真实会话请求并回到原工作区", async ({ page }) => {
  const f = await fixture(page, true);
  await workspaceRoundtrip(page, f.first, f.other);
  expect(f.switches).toEqual([f.other, f.first]);
});
test("D45 fixture: 第二成员缺失时明确阻塞，零次换票", async ({ page }) => {
  const f = await fixture(page, false);
  await expect(workspaceRoundtrip(page, f.first, f.other)).rejects.toThrow("D45_BLOCKED_QA_SECOND_MEMBERSHIP_OR_PAIR_MISSING");
  expect(f.switches).toEqual([]);
});
test("D45 fixture: 切回拒绝不能算成功", async ({ page }) => {
  const f = await fixture(page, true, true);
  await expect(workspaceRoundtrip(page, f.first, f.other)).rejects.toThrow("D45_RETURN_TOKEN_REJECTED");
  expect(f.switches).toEqual([f.other, f.first]);
});

test("D45 fixture: 去程换票后路由未到达，报告路由而非换票", async ({ page }) => {
  const f = await fixture(page, true, false, "route");
  const markers: string[] = [];
  await expect(workspaceRoundtrip(page, f.first, f.other, m => markers.push(m))).rejects.toThrow("D45_OUTBOUND_ROUTE_FAILED");
  expect(markers).toEqual(["D45_OUTBOUND_ROUTE_FAILED", "D45_OUTBOUND_ROUTE_CONNECTION_OPEN", "D45_FALLBACK_VERIFIED"]);
});
test("D45 fixture: 独立保留去程连接状态与恢复面板失败", async ({ page }) => {
  const f = await fixture(page, true, false, "double");
  const markers: string[] = [];
  await expect(workspaceRoundtrip(page, f.first, f.other, m => markers.push(m))).rejects.toThrow("D45_FAILED_RETURN_TO_ORIGINAL_UNCONFIRMED");
  expect(markers).toEqual(["D45_OUTBOUND_CONNECTION_CLOSING", "D45_FALLBACK_PANEL_PHASE_AFTER_ROUTE","D45_FALLBACK_PANEL_STATE_OPEN","D45_FALLBACK_PANEL_ROWS_TWO_PLUS","D45_FALLBACK_PANEL_TARGET_ROWS_ONE","D45_FALLBACK_PANEL_SELECTED_ZERO","D45_FALLBACK_PANEL_RELATION_NONE","D45_FALLBACK_PANEL_SELECTED_FAILED"]);
});

for (const [scenario, expected] of [
  ["empty", ["ROWS_ZERO", "TARGET_ROWS_ZERO", "SELECTED_ZERO", "RELATION_NONE"]],
  ["wrong", ["ROWS_TWO_PLUS", "TARGET_ROWS_ONE", "SELECTED_ONE", "RELATION_OTHER_DESIGNATED"]],
] as const) test("D45 fixed panel snapshot: " + scenario, async ({page}) => {
  const f = await fixture(page, true, false, scenario);
  const markers: string[] = [];
  await expect(workspaceRoundtrip(page, f.first, f.other, m => markers.push(m))).rejects.toThrow("D45_OUTBOUND_PANEL_SELECTED_FAILED");
  expect(markers).toEqual(["D45_OUTBOUND_PANEL_PHASE_AFTER_ROUTE","D45_OUTBOUND_PANEL_STATE_OPEN", ...expected.map(code => "D45_OUTBOUND_PANEL_" + code), "D45_OUTBOUND_PANEL_SELECTED_FAILED", "D45_FALLBACK_VERIFIED"]);
});

for (const [scenario, expected] of [
  ["http503", "RELOAD_REJECTED"], ["cancel", "RELOAD_FAILED"],
  ["members503", "MEMBERSHIP_STATUS_REJECTED"], ["badJSON", "MEMBERSHIP_PARSE_FAILED"],
  ["badShape", "MEMBERSHIP_SHAPE_FAILED"],
] as const) test("D45 restart setup: " + scenario, async ({ page }) => {
  const f = await fixture(page, true);
  await page.route("**/*", async route => {
    if (route.request().isNavigationRequest()) {
      if (scenario === "http503") return route.fulfill({ status: 503, body: "SYNTH_PRIVATE_CANARY" });
      if (scenario === "cancel") return route.abort("aborted");
    }
    if (new URL(route.request().url()).pathname === "/api/session/workspaces") {
      if (scenario === "members503") return route.fulfill({ status: 503, body: "SYNTH_PRIVATE_CANARY" });
      if (scenario === "badJSON") return route.fulfill({ body: "SYNTH_PRIVATE_CANARY" });
      if (scenario === "badShape") return route.fulfill({ json: { workspaces: [{name: 42}] } });
    }
    return route.fallback();
  });
  const markers: string[] = [];
  await expect(workspaceRoundtrip(page, f.first, f.other, m => markers.push(m))).rejects.toThrow("D45_START_" + expected);
  expect(markers).toEqual(["D45_START_" + expected]);
  expect(f.switches).toEqual([]);
});

test("D45 remount after reload: detached trigger is panel-open failure, not generic", async ({ page }) => {
  const f = await fixture(page, true);
  await page.route("**/*", route => route.request().isNavigationRequest()
    ? route.fulfill({contentType:"text/html",body:'<div>SYNTH_PRIVATE_CANARY</div><script>fetch("/api/session/workspaces")</script>'})
    : route.fallback());
  const markers: string[] = [];
  await expect(workspaceRoundtrip(page, f.first, f.other, m => markers.push(m))).rejects.toThrow("D45_START_PANEL_OPEN_FAILED");
  expect(markers).toEqual(["D45_START_PANEL_OPEN_FAILED"]);
  expect(f.switches).toEqual([]);
});
