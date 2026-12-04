import { afterEach, expect, test } from "bun:test";
import type { HostedRetentionWorkspace, PrivacyRequestView } from "@surreal-ck/shared/ops-legal-billing";
import { Window } from "happy-dom";
import { legalBillingMarkup, setupLegalBilling } from "./legal-billing";

let window: Window | undefined;
afterEach(async () => { await window?.happyDOM.close(); });

function mount(handler: (path: string, body: unknown) => unknown) {
  window = new Window({ url: "https://ops.example.test" });
  const document = window.document as unknown as Document;
  document.body.innerHTML = legalBillingMarkup();
  const root = document.querySelector<HTMLElement>("#legalbilling-view")!;
  const writes: { path: string; body: unknown }[] = [];
  const component = setupLegalBilling({
    root,
    isSignedIn: () => true,
    async api<T>(path: string, init?: RequestInit): Promise<T> {
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (body) writes.push({ path, body });
      return handler(path, body) as T;
    },
  });
  const get = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
  return {
    root, get, writes, load: component.load,
    set(selector: string, value: string) {
      const field = get<HTMLInputElement | HTMLSelectElement>(selector);
      field.value = value;
      field.dispatchEvent(new window!.Event("change") as unknown as Event);
    },
    async submit(selector: string) {
      get<HTMLFormElement>(selector).requestSubmit();
      await Bun.sleep(0);
    },
  };
}

test("隐私组件高亮逾期，答复只发送决定、时间和摘要引用，并可从原案登记申诉", async () => {
  const row: PrivacyRequestView = {
    id: "privacy_request:fixture", kind: "access", jurisdiction: "oregon", receivedAt: "2026-01-01T00:00:00.000Z",
    dueAt: "2026-02-15T00:00:00.000Z", decision: null, originalRequestId: null,
    respondedAt: null, responseSummaryRef: null, overdue: true,
  };
  let responded = false;
  const view = mount((path, body) => {
    if (path === "/ops/privacy-requests" && body) return { item: { id: "privacy_request:appeal" } };
    if (path === "/ops/privacy-requests/respond") {
      responded = true;
      return { item: { ...row, ...body as object, overdue: false } };
    }
    if (path.startsWith("/ops/privacy-requests")) {
      return { items: responded ? path.includes("includeResponded=true") ? [{ ...row,
        decision: "denied", respondedAt: "2026-02-16T00:00:00.000Z", responseSummaryRef: "reply-42", overdue: false,
      }] : [] : [row], nextOffset: null };
    }
    throw new Error("403: 运营账号没有执行此操作的能力");
  });
  await view.load();
  expect(view.get("#privacy-queue .ops-overdue").textContent).toContain("逾期");
  expect(view.get("#privacy-queue time").getAttribute("datetime")).toBe(row.dueAt);
  view.get("#privacy-queue [data-respond]").click();
  view.set('#privacy-respond [name="respondedAt"]', "2026-02-16T00:00");
  view.set('#privacy-respond [name="decision"]', "denied");
  view.set('#privacy-respond [name="responseSummaryRef"]', "reply-42");
  await view.submit("#privacy-respond");
  expect(view.writes).toEqual([{ path: "/ops/privacy-requests/respond", body: {
    id: row.id, decision: "denied", respondedAt: "2026-02-16T00:00:00.000Z", responseSummaryRef: "reply-42",
  } }]);
  expect(view.root.querySelector("#privacy-queue .ops-overdue")).toBeNull();
  view.get<HTMLInputElement>("#privacy-include-responded").click();
  await Bun.sleep(0);
  view.get("#privacy-queue [data-appeal]").click();
  expect(view.get<HTMLSelectElement>('#privacy-register [name="kind"]').value).toBe("appeal");
  expect(view.get<HTMLInputElement>('#privacy-register [name="originalRequestId"]').value).toBe(row.id);
  view.set('#privacy-register [name="receivedAt"]', "2026-02-17T10:15");
  await view.submit("#privacy-register");
  expect(view.writes[1]).toEqual({ path: "/ops/privacy-requests", body: {
    caseKey: expect.stringMatching(/^[0-9a-f-]{36}$/u), kind: "appeal", jurisdiction: "oregon",
    receivedAt: "2026-02-17T10:15:00.000Z", originalRequestId: row.id,
  } });
  expect(view.get("#privacy-action-status").textContent).toContain("已登记 privacy_request:appeal");
});

test("托管组件选择工作区后显示导出窗口，保全保存不需要结束时间或交接引用", async () => {
  const row: HostedRetentionWorkspace = {
    id: "workspace:fixture", key: "fixture", name: "受管工作区", status: "active", endedAt: "2026-01-01T00:00:00.000Z",
    deleteAfter: "2026-01-31T00:00:00.000Z", daysUntilDelete: 12, exportHandoffRef: "handoff-42",
    hold: false, purgeStarted: false, updatedAt: "2026-01-10T00:00:00.123456789Z",
  };
  const view = mount((path, body) => {
    if (path.startsWith("/ops/hosted-retention/workspaces")) return body ? { item: { ...row, hold: true } } : { items: [row] };
    if (path === "/ops/hosted-retention/dry-run") return { candidates: [], missingExportHandoff: 1 };
    throw new Error("403: 运营账号没有执行此操作的能力");
  });
  await view.load();
  expect(view.get("#hosted-preview-status").textContent).toContain("1 个缺少交接凭证");
  await view.submit("#hosted-workspace-search");
  view.set("#hosted-workspace-choice", row.id);
  expect(view.get("#hosted-window").textContent).toContain("12 天");
  view.get<HTMLInputElement>('#hosted-hold [name="hold"]').checked = true;
  await view.submit("#hosted-hold");
  expect(view.writes).toEqual([{ path: "/ops/hosted-retention/workspaces", body: {
    workspaceId: row.id, expectedUpdatedAt: row.updatedAt, action: "set_hold", hold: true,
  } }]);
  expect(view.get("#hosted-window").textContent).toContain("保全中");
  view.get<HTMLInputElement>('#hosted-end [name="confirmed"]').checked = true;
  await view.submit("#hosted-end");
  expect(view.writes[1]).toEqual({ path: "/ops/hosted-retention/workspaces", body: {
    workspaceId: row.id, expectedUpdatedAt: row.updatedAt, action: "register", endedAt: row.endedAt,
    exportHandoffRef: row.exportHandoffRef, confirmed: true,
  } });
});

test("Paddle 组件按所选订阅和两个目标提交，保留已绑定但被现有分配阻止的结果", async () => {
  const item = { subscriptionId: "sub_fixture", customerId: "ctm_fixture", planCode: "team_usd_monthly",
    seatQuantity: 7, status: "active", quotaState: "pending_claim" };
  let claimed = false;
  const view = mount((path) => {
    if (path.startsWith("/ops/paddle/pending-claims")) return { items: claimed ? [] : [item], nextOffset: null };
    if (path.startsWith("/ops/paddle/claim-targets?kind=workspace")) return { items: [{ id: "workspace:fixture", key: "test", name: "<工作区>" }] };
    if (path.startsWith("/ops/paddle/claim-targets?kind=billing_account")) return { items: [{ id: "billing_account:fixture", key: "account", name: "计费账户" }] };
    if (path === "/ops/paddle/claims") { claimed = true; return { result: "blocked_by_assignment" }; }
    throw new Error("403: 运营账号没有执行此操作的能力");
  });
  await view.load();
  expect(view.get("#paddle-queue").textContent).toContain("team_usd_monthly");
  expect(view.get("#paddle-queue").textContent).toContain("ctm_fixture");
  view.get("#paddle-queue [data-claim]").click();
  await view.submit("#paddle-workspace-search");
  await view.submit("#paddle-account-search");
  view.set("#paddle-workspace-choice", "workspace:fixture");
  view.set("#paddle-account-choice", "billing_account:fixture");
  const workspace = view.get<HTMLSelectElement>("#paddle-workspace-choice");
  expect(workspace.options[workspace.selectedIndex]?.textContent).toContain("<工作区>");
  view.get<HTMLInputElement>('#paddle-claim [name="confirmed"]').checked = true;
  await view.submit("#paddle-claim");
  expect(view.writes).toEqual([{ path: "/ops/paddle/claims", body: {
    subscriptionId: item.subscriptionId, customerId: item.customerId, workspaceId: "workspace:fixture",
    billingAccountId: "billing_account:fixture", confirmed: true,
  } }]);
  expect(view.get("#paddle-claim-status").textContent).toContain("已绑定，现有分配优先");
  expect(view.root.querySelector("#paddle-queue [data-claim]")).toBeNull();
});
