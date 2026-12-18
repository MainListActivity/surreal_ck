import { expect, test } from "bun:test";
import { observeWorkspaceRequest } from "./workspace-request-observation";
import { isWorkspaceEnd, waitBand, workspaceRoute, type WorkspaceEnd } from "@surreal-ck/shared/workspace-request-observation";

test("首个结束原因锁定，未收到头的截止不伪装为已收到或重复计数", () => {
  const page = new EventTarget(), ends: WorkspaceEnd[] = [];
  let now = 5_000;
  const obs = observeWorkspaceRequest("startup", event => ends.push(event), page, () => now);
  now += 15_001;
  obs.end("deadline"); obs.end("unmounted"); page.dispatchEvent(new Event("pagehide")); obs.finish();
  expect(ends).toEqual([{ route: "startup", reason: "deadline", phase: "before_headers", wait: "ge14" }]);
});

test("读正文时截止与等待头不同；页面离开但请求尚在不是已证实 499", () => {
  for (const reason of ["superseded", "session_changed", "route_changed", "unmounted", "pagehide_pending", "unknown"] as const) {
    const page = new EventTarget(), ends: WorkspaceEnd[] = [];
    let now = 0;
    const obs = observeWorkspaceRequest("list", event => ends.push(event), page, () => now);
    obs.headers(); now += 1522;
    if (reason === "pagehide_pending") page.dispatchEvent(new Event("pagehide")); else obs.end(reason);
    obs.end("caller_abort");
    expect(ends).toEqual([{ route: "list", reason, phase: "after_headers", wait: "1to5" }]);
  }
});

test("完成正常请求不发遥测，不记录输入或 ID，旁路不入三个端点", () => {
  const ends: WorkspaceEnd[] = [], page = new EventTarget();
  const obs = observeWorkspaceRequest("switch", e => ends.push(e), page);
  obs.finish(); page.dispatchEvent(new Event("pagehide")); obs.end("caller_abort");
  expect(ends).toHaveLength(0);
  expect(workspaceRoute("/api/session/switch-workspace", "GET")).toBeUndefined();
  expect(workspaceRoute("/api/test/progress", "GET")).toBeUndefined();
  expect([999, 1000, 5000, 14000].map(waitBand)).toEqual(["lt1", "1to5", "5to14", "ge14"]);
  expect(isWorkspaceEnd({ route: "list", reason: "unknown", phase: "before_headers", wait: "lt1", account: "private" })).toBe(false);
});
