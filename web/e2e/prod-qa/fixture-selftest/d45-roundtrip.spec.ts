import { expect, test, type Page } from "@playwright/test";
import { workspaceRoundtrip } from "../helpers/d45-roundtrip";

async function fixture(page: Page, second: boolean, rejectReturn = false) {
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
    return route.fulfill({ contentType: "text/html", body: `<button class="workspace-name">Menu</button>
    <section class="workspace-switcher-panel" hidden><i class="conn" data-state="open">●</i><div></div></section>
    <script>const panel=document.querySelector("section"), trigger=document.querySelector(".workspace-name");
    trigger.onclick=()=>{panel.hidden=!panel.hidden;panel.classList.toggle("open",!panel.hidden)};
    let current=location.pathname.split("/")[2];fetch("/api/session/workspaces").then(r=>r.json()).then(({workspaces})=>{
      function render(){panel.querySelector("div").replaceChildren(...workspaces.map(w=>{
        const b=document.createElement("button");b.className="workspace-row";const n=document.createElement("strong");
        n.textContent=w.name;b.append(n);if(w.slug===current)b.setAttribute("aria-current","true");
        b.onclick=async()=>{const r=await fetch("/api/session/switch-workspace",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({workspaceSlug:w.slug})});
          if(!r.ok)return; current=w.slug;history.pushState({}, "", "/w/"+current);trigger.click();render();};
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
  await expect(workspaceRoundtrip(page, f.first, f.other)).rejects.toThrow("D45_SWITCH_REJECTED");
  expect(f.switches).toEqual([f.other, f.first]);
});
