import { trialFormat } from "../lib/i18n/workspace";
import { expect, mock, test } from "bun:test";
import { validateWebRuntimeConfig, type WebRuntimeConfig } from "@surreal-ck/shared/web-runtime-config";
import { readFileSync } from "node:fs";
import { createRawSnippet } from "svelte";
import { compile } from "svelte/compiler";
import { render } from "svelte/server";
import { buildBrowserTitle } from "../lib/browser-title";
import { billingEn } from "../lib/i18n/billing.en";
import { billingZh } from "../lib/i18n/billing.zh";
import { hostedProviderLink } from "../lib/provider-links";
import { parseRoute, workspacePath } from "../lib/route";
import { openWorkspaceBillingPortal, type BillingState } from "../lib/workspace-billing";

let runtimeFixture: WebRuntimeConfig | undefined;

Bun.plugin({
  name: "workspace-billing-component-test",
  setup(build) {
    // Override only this SSR fixture's configuration source. The provider policy itself is real.
    build.module("sck-billing-fixture:provider-links", () => ({
      loader: "object",
      exports: {
        hostedProviderLink: (key: Parameters<typeof hostedProviderLink>[0]) => hostedProviderLink(key, runtimeFixture?.mode),
      },
    }));
    build.onLoad({ filter: /\/(BillingPaymentReturn|WorkspaceBillingDetails|TranscriptionUsage|TrialNotice)\.svelte$/u }, ({ path }) => {
      let contents = compile(readFileSync(path, "utf8"), { generate: "server", filename: path }).js.code;
      if (path.endsWith("/WorkspaceBillingDetails.svelte")) {
        const providerImport = '"../lib/provider-links"';
        if (!contents.includes(providerImport)) throw new Error("Billing fixture provider import not found");
        contents = contents.replace(providerImport, '"sck-billing-fixture:provider-links"');
      }
      return { contents, loader: "js" };
    });
  },
});
const { default: Details } = await import("./WorkspaceBillingDetails.svelte");

const bound = {
  kind: "ready",
  billing: {
    canManageSubscription: true,
    subscription: {
      planCode: "business_usd_monthly", seats: 7, status: "active", scheduledCancellation: true,
      currentPeriodStart: "2026-11-28T00:00:00.000Z",
      currentPeriodEnd: "2026-12-28T00:00:00.000Z",
      nextBilledAt: "2026-12-26T08:00:00.000Z",
      cancellationAt: "2026-12-28T00:00:00.000Z",
    },
    transactions: [
      { id: "txn_fixture", occurredAt: "2026-12-01T00:00:00.000Z", amountMinor: "1200",
        taxMinor: "100", currency: "USD", status: "completed", refunds: [] },
      { id: "txn_jpy", occurredAt: null, amountMinor: "999", taxMinor: "0", currency: "JPY", status: "past_due", refunds: [] },
      { id: "txn_precise", occurredAt: null, amountMinor: "900719925474099399",
        taxMinor: "-1", currency: "USD", status: "completed", refunds: [] },
    ],
  },
} satisfies BillingState;

test("转录额度独立于账单权限显示，非托管隐藏，用尽时提供双语提示", () => {
  const html = (copy: typeof billingZh, languageTag: string, usedHours: number | null) =>
    render(Details, { props: {
      state: { kind: "forbidden" }, copy, languageTag, workspaceName: "Fixture", aiCredits: 1200,
      transcription: usedHours === null ? null : { usedHours, totalHours: 45, exhausted: usedHours >= 45 },
    } }).body.replaceAll(/<!--.*?-->/gu, "");
  const zh = html(billingZh, "zh-CN", 1.25);
  expect(zh).toContain("AI 额度");
  expect(zh).toContain("已用 1.25 小时 / 共 45 小时");
  expect(zh).not.toContain("转录额度已用完");
  const en = html(billingEn, "en-US", 45);
  expect(en).toContain("45 hours used / 45 hours total");
  expect(en).toContain("You've used all your transcription hours for this billing month.");
  expect(html(billingZh, "zh-CN", 45)).toContain("本计费月的转录额度已用完");
  expect(html(billingEn, "en-US", null)).not.toContain("Transcription quota");
});

test("转录无权益时显示「不含转录」而非「已用完」，订阅 active 但权益失效时显示用户可感知状态", () => {
  // 修复清单③：retention/无权益不是「额度用完」。
  const unentitled = render(Details, { props: {
    state: { kind: "forbidden" }, copy: billingZh, languageTag: "zh-CN", workspaceName: "Fixture",
    transcription: { usedHours: 0, totalHours: 0, exhausted: true, unentitled: true },
  } }).body.replaceAll(/<!--.*?-->/gu, "");
  expect(unentitled).toContain("当前权益不包含托管转录额度");
  expect(unentitled).not.toContain("转录额度已用完");
  const unentitledEn = render(Details, { props: {
    state: { kind: "forbidden" }, copy: billingEn, languageTag: "en-US", workspaceName: "Fixture",
    transcription: { usedHours: 0, totalHours: 0, exhausted: true, unentitled: true },
  } }).body.replaceAll(/<!--.*?-->/gu, "");
  expect(unentitledEn).toContain("does not include hosted transcription");
  expect(unentitledEn).not.toContain("used all your transcription hours");
  // 向后兼容：旧服务端无 unentitled 字段时维持原「已用完」行为。
  const legacy = render(Details, { props: {
    state: { kind: "forbidden" }, copy: billingZh, languageTag: "zh-CN", workspaceName: "Fixture",
    transcription: { usedHours: 0, totalHours: 0, exhausted: true },
  } }).body.replaceAll(/<!--.*?-->/gu, "");
  expect(legacy).toContain("本计费月的转录额度已用完");

  // 修复清单⑤：Paddle active 但权益基数为 none（全额退款/撤销）→ 用户可感知状态，不照搬 active。
  const active = (base: string | null, copy: typeof billingZh, tag: string) => render(Details, { props: {
    state: { ...bound, billing: { ...bound.billing, subscription: { ...bound.billing.subscription!, status: "active" } } },
    copy, languageTag: tag, workspaceName: "Fixture", entitlementBase: base,
  } }).body.replaceAll(/<!--.*?-->/gu, "");
  expect(active("none", billingZh, "zh-CN")).toContain("权益已失效（工作区只读）");
  expect(active("none", billingEn, "en-US")).toContain("Access revoked (read-only)");
  // 权益基数正常或未取到（null）时维持原始状态显示。
  expect(active("subscription", billingZh, "zh-CN")).toContain("正常");
  expect(active(null, billingZh, "zh-CN")).toContain("正常");
  // 非 active/trialing 状态不受权益基数影响：canceled 照旧显示已取消。
  const canceled = render(Details, { props: {
    state: { ...bound, billing: { ...bound.billing, subscription: { ...bound.billing.subscription!, status: "canceled" } } },
    copy: billingZh, languageTag: "zh-CN", workspaceName: "Fixture", entitlementBase: "none",
  } }).body.replaceAll(/<!--.*?-->/gu, "");
  expect(canceled).toContain("已取消");
  expect(canceled).not.toContain("权益已失效");
});

test("账单组件用所选语言渲染已绑定订阅、UTC 账期与不同币种的交易", () => {
  const zh = render(Details, { props: { state: bound, copy: billingZh, languageTag: "zh-CN", workspaceName: "Fixture" } }).body;
  expect(zh).toContain("订阅与账单");
  expect(zh).toContain("Business（月付）");
  expect(zh).toContain("管理订阅");
  expect(zh).toContain("已完成");

  const en = render(Details, { props: {
    state: bound, copy: billingEn, languageTag: "en-US", workspaceName: "Fixture", portalBusy: true,
  } }).body;
  expect(en).toContain('lang="en-US"');
  expect(en).toContain("Business (monthly)");
  expect(en).toContain("Scheduled cancellation");
  expect(en).toContain(">Yes<");
  expect(en).toContain('datetime="2026-12-26T08:00:00.000Z"');
  expect(en).toContain("$12.00");
  expect(en).toContain("$1.00");
  expect(en).toContain("¥999");
  expect(en).toContain("$9,007,199,254,740,993.99");
  expect(en).toContain("-$0.01");
  expect(en).toContain("Past due");
  expect(en).toMatch(/<button[^>]+disabled[^>]*>\s*Opening Paddle/u);
  expect(en).not.toContain("查看套餐并升级");
});

test("沙盒变更入口缺省不渲染；只有服务端允许且当前仍是管理员才显示", () => {
  const changeEntry = createRawSnippet(() => ({ render: () => "<button>Sandbox scoped proof</button>" }));
  const props = { copy: billingZh, languageTag: "zh-CN", workspaceName: "Fixture", changeEntry };
  const permitted = { ...bound, billing: { ...bound.billing, canChangeSandboxSubscription: true as const } };
  expect(render(Details, { props: { ...props, state: bound, canManage: true } }).body).not.toContain("Sandbox scoped proof");
  expect(render(Details, { props: { ...props, state: permitted, canManage: false } }).body).not.toContain("Sandbox scoped proof");
  expect(render(Details, { props: { ...props, state: permitted, canManage: true } }).body).toContain("Sandbox scoped proof");
});

test("未绑定显示套餐说明、营销价格入口及认领插槽，受限时不渲染任何账单操作", () => {
  const props = {
    copy: billingEn, languageTag: "en-US", workspaceName: "Fixture",
    claimEntry: createRawSnippet(() => ({ render: () => "<button>Claim fixture</button>" })),
  };
  const unbound: BillingState = {
    kind: "ready", billing: { subscription: null, transactions: [], canManageSubscription: false },
  };
  const pageOrigin = "https://billing-fixture.test";
  const renderUnbound = (mode?: WebRuntimeConfig["mode"]) => {
    runtimeFixture = mode ? validateWebRuntimeConfig({
      schemaVersion: 1, mode, apiBaseUrl: "", surrealUrl: "wss://billing-fixture.test/rpc",
      oidc: { issuer: "https://idp-fixture.test/login", clientId: "fixture", audience: "fixture", redirectUri: pageOrigin + "/auth/callback" },
    }, { pageOrigin }) : undefined;
    try {
      return render(Details, { props: { ...props, state: unbound } }).body;
    } finally {
      runtimeFixture = undefined;
    }
  };
  const empty = renderUnbound("hosted");
  expect(empty).toContain("No paid subscription is linked");
  expect(empty).toContain('href="https://www.maplayer.top/pricing/"');
  expect(empty).toContain("Claim fixture");
  expect(empty).not.toContain("Manage subscription");
  expect(empty).not.toContain("<table");
  for (const mode of ["self-hosted", undefined] as const) {
    const nonHosted = renderUnbound(mode);
    expect(nonHosted).toContain("No paid subscription is linked");
    expect(nonHosted).not.toContain('href="https://www.maplayer.top/pricing/"');
  }

  const forbidden = render(Details, { props: { ...props, state: { kind: "forbidden" } } }).body;
  expect(forbidden).toContain("Only admins of this workspace");
  expect(forbidden).not.toContain("Claim fixture");
  expect(forbidden).not.toContain("View plans and upgrade");
  expect(forbidden).not.toContain("Manage subscription");
});


test("欠费只提示处理当前订阅付款，无权限只联系管理员，仍在付费不出现欠费入口", () => {
  const overdue = (canManageSubscription: boolean): BillingState => ({
    ...bound, billing: { ...bound.billing, canManageSubscription,
      subscription: { ...bound.billing.subscription!, status: "past_due" } },
  });
  const html = (state: BillingState, copy: typeof billingEn, languageTag: string, canManage = true) =>
    render(Details, { props: { workspaceName: "Fixture", slug: "fixture-workspace",
      state, copy, languageTag, canManage, writeStatus: "lapsed" } }).body;
  for (const [copy, tag, action, help] of [
    [billingZh, "zh-CN", "更新付款方式", "请联系工作区管理员"],
    [billingEn, "en-US", "Update payment method", "Contact your workspace administrator"],
  ] as const) {
    expect(html(overdue(true), copy, tag)).toContain(action);
    expect(html(overdue(true), copy, tag)).not.toContain('href="https://www.maplayer.top/pricing/"');
    expect(html(overdue(false), copy, tag)).toContain(help);
    expect(html(overdue(false), copy, tag)).not.toContain(action);
    expect(html({ kind: "forbidden" }, copy, tag, false)).toContain(help);
    expect(html(bound, copy, tag)).not.toContain(action);
  }
});


test("已有订阅但没有门户权限时只展示账单；有权限时以所选语言显示管理入口", () => {
  const props = { copy: billingEn, languageTag: "en-US", workspaceName: "Fixture" };
  expect(render(Details, { props: { ...props, state: bound } }).body).toContain("Manage subscription");
  const readOnly = render(Details, { props: { ...props, state: {
    ...bound, billing: { ...bound.billing, canManageSubscription: false },
  } } }).body;
  expect(readOnly).toContain("Business (monthly)");
  expect(readOnly).not.toContain("Manage subscription");
});

test("退款撤权后仍续费：中英文分别覆盖有权限、无权限与日期未知", () => {
  const nextBilledAt = "2027-01-05T08:00:00.000Z";
  type Notice = { kind: "contact" } | { kind: "unknown"; cause: "refund" | "chargeback" }
    | { kind: "renewing"; cause: "refund" | "chargeback"; nextBilledAt: string };
  const renderCase = (copy: typeof billingZh, languageTag: string, revokedRenewal: Notice) => render(Details, {
    props: {
      copy, languageTag, workspaceName: "Fixture", canManage: true, writeStatus: "lapsed",
      state: {
        kind: "ready",
        billing: {
          ...bound.billing,
          canManageSubscription: revokedRenewal.kind !== "contact",
          revokedRenewal,
        },
      } as BillingState,
    },
  }).body.replaceAll(/<!--.*?-->/gu, "");

  for (const [copy, tag, manage, known, unknown, contact] of [
    [billingZh, "zh-CN", "管理订阅", "权益已因全额退款停用，但订阅仍会在", "暂时无法确认订阅是否仍会续费", "如需核对或停止续费，请联系付款方"],
    [billingEn, "en-US", "Manage subscription",
      "Access was disabled because of a full refund, but the subscription is still due to renew on",
      "We can't confirm whether the subscription will still renew",
      "To check or stop renewal, contact the person responsible for payment"],
  ] as const) {
    const renewing = renderCase(copy, tag, { kind: "renewing", cause: "refund", nextBilledAt });
    expect(renewing).toContain(known);
    expect(renewing).toContain(manage);
    expect(renewing).toContain(new Intl.DateTimeFormat(tag, {
      year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
      timeZone: "UTC", timeZoneName: "short",
    }).format(new Date(nextBilledAt)));

    const unclear = renderCase(copy, tag, { kind: "unknown", cause: "refund" });
    expect(unclear).toContain(unknown);
    expect(unclear).toContain(manage);

    const visitor = renderCase(copy, tag, { kind: "contact" });
    expect(visitor).toContain(contact);
    expect(visitor).not.toContain(manage);
    expect(visitor).not.toContain(known);
  }
});

test("中英文显示退款状态、实退金额和时间，以及计划到期或实际结束日期", () => {
  const renderBilling = (state: BillingState, copy = billingEn, languageTag = "en-US") =>
    render(Details, { props: { state, copy, languageTag, workspaceName: "Fixture" } }).body.replaceAll(/<!--.*?-->/gu, "");
  const state = {
    kind: "ready",
    billing: {
      ...bound.billing,
      transactions: [
        { ...bound.billing.transactions[0]!, status: "partially_refunded", refunds: [
          { id: "adj_partial", amountMinor: "400", currency: "USD", occurredAt: "2026-12-08T12:00:00.000Z" },
        ] },
        { ...bound.billing.transactions[1]!, status: "refunded", refunds: [
          { id: "adj_full", amountMinor: "999", currency: "JPY", occurredAt: "2026-12-09T12:00:00.000Z" },
        ] },
      ],
    },
  } satisfies BillingState;
  const zh = renderBilling(state, billingZh, "zh-CN");
  expect(zh).toContain("部分退款");
  expect(zh).toContain("已退款");
  expect(zh).toMatch(/将于\s*<time datetime="2026-12-28T00:00:00.000Z">2026年12月28日<\/time>\s*到期（取消后至周期末可用）/u);

  const en = renderBilling(state);
  expect(en).toMatch(/Partially refunded[\s\S]*?\$4\.00[\s\S]*?datetime="2026-12-08T12:00:00.000Z"/u);
  expect(en).toMatch(/Refunded[\s\S]*?¥999[\s\S]*?datetime="2026-12-09T12:00:00.000Z"/u);
  expect(en).toMatch(/Expires on\s*<time datetime="2026-12-28T00:00:00.000Z">Dec 28, 2026<\/time>\s*\(available until the end of the billing period after cancellation\)/u);

  const canceled = renderBilling({
    ...state, billing: { ...state.billing, subscription: {
      ...state.billing.subscription, status: "canceled", scheduledCancellation: false, cancellationAt: "2026-12-09T12:00:00.000Z",
    } },
  });
  expect(canceled).toMatch(/Ended on\s*<time datetime="2026-12-09T12:00:00.000Z">Dec 9, 2026<\/time>/u);
  expect(canceled).not.toContain(billingEn.accessUntilPeriodEnd);
});

test("加载和门户失败提供双语提示，空交易不渲染空表格", () => {
  const props = { copy: billingZh, languageTag: "zh-CN", workspaceName: "Fixture" };
  const loading = render(Details, { props: { ...props, state: { kind: "loading" } } }).body;
  expect(loading).toContain("正在加载账单");
  const failure = render(Details, { props: { ...props, state: { kind: "error" } } }).body;
  expect(failure).toContain('role="alert"');
  expect(failure).toContain("重试");
  const portalFailure = render(Details, { props: {
    ...props, state: { kind: "ready", billing: { ...bound.billing, transactions: [] } }, portalIssue: "portalUnavailable",
  } }).body;
  expect(portalFailure).toContain("无法打开 Paddle 客户门户");
  expect(portalFailure).toContain("暂无此订阅的交易");
  expect(portalFailure).not.toContain("<table");
});

test("门户未授权时双语解释该找谁办理，不显示任何交易归属或管理按钮", () => {
  for (const [copy, languageTag] of [[billingZh, "zh-CN"], [billingEn, "en-US"]] as const) {
    const html = render(Details, { props: {
      copy, languageTag, workspaceName: "Fixture",
      state: { kind: "ready", billing: { ...bound.billing, canManageSubscription: false } },
    } }).body;
    expect(html).toContain(copy.portalUnavailable);
    expect(html).not.toContain(copy.manageSubscription);
  }
});

test("点击时同步打开窗口并切断 opener，每次使用新会话", async () => {
  const popup = { opener: {}, location: { replace: mock() }, close: mock(), closed: false };
  const open = mock(() => popup);
  const signal = new AbortController().signal;
  const start = mock(async (slug: string, requestSignal: AbortSignal) => {
    expect(slug).toBe("acme");
    expect(requestSignal).toBe(signal);
    expect(open.mock.calls.length).toBeGreaterThan(0);
    expect(popup.opener).toBeNull();
    return { status: 200, url: `https://customer-portal.paddle.com/cpl_fixture?token=${open.mock.calls.length}` };
  });
  expect(await openWorkspaceBillingPortal("acme", signal, start, open)).toBeNull();
  expect(await openWorkspaceBillingPortal("acme", signal, start, open)).toBeNull();
  expect(start).toHaveBeenCalledTimes(2);
  expect(popup.location.replace.mock.calls).toEqual([
    ["https://customer-portal.paddle.com/cpl_fixture?token=1"],
    ["https://customer-portal.paddle.com/cpl_fixture?token=2"],
  ]);
  expect(popup.close).not.toHaveBeenCalled();
});

test("弹窗被拦截时不创建会话，失败或离开工作区时关闭空白窗口", async () => {
  const popup = { opener: {}, location: { replace: mock() }, close: mock(), closed: false };
  const controller = new AbortController();
  const start = mock(async () => ({ status: 409 }));
  expect(await openWorkspaceBillingPortal("acme", controller.signal, start, () => null)).toBe("popupBlocked");
  expect(start).not.toHaveBeenCalled();
  expect(await openWorkspaceBillingPortal("acme", controller.signal, start, () => popup)).toBe("portalUnavailable");
  expect(await openWorkspaceBillingPortal("acme", controller.signal, async () => {
    controller.abort();
    return { status: 200, url: "https://customer-portal.paddle.com/cpl_fixture?token=fixture" };
  }, () => popup)).toBeNull();
  expect(popup.close).toHaveBeenCalledTimes(2);
  expect(popup.location.replace).not.toHaveBeenCalled();
});

test("门户 API 权限不足时关闭空白窗口并返回明确的双语错误", async () => {
  const popup = { opener: {}, location: { replace: mock() }, close: mock(), closed: false };
  const signal = new AbortController().signal;
  const issue = await openWorkspaceBillingPortal("acme", signal,
    async () => ({ status: 502, code: "paddle-portal-permission" }), () => popup);
  expect(issue).toBe("portalPermission");
  expect(popup.close).toHaveBeenCalledTimes(1);
  for (const [copy, languageTag] of [[billingEn, "en-US"], [billingZh, "zh-CN"]] as const) {
    const { body } = render(Details, { props: { copy, languageTag, workspaceName: "Fixture", state: bound, portalIssue: issue } });
    expect(body).toContain("customer_portal_session.write");
  }
});

test("账单深链接及侧栏入口接入当前工作区管理员条件", () => {
  const route = parseRoute(workspacePath("acme", "billing"));
  expect(route).toEqual({ kind: "workspace", slug: "acme", page: "billing" });
  expect(buildBrowserTitle({ route })).toContain("订阅与账单 - acme");
  expect(buildBrowserTitle({ route, billingPageTitle: billingEn.title })).toContain("Subscription & billing - acme");
  const sideNav = readFileSync(new URL("../components/SideNav.svelte", import.meta.url), "utf8");
  expect(sideNav).toMatch(/\{#if canOpenAdminConsole\}\s*<button[^>]+class:active=\{page === "billing"\}[\s\S]*?\$billingCatalog\.messages\.title/u);
  const shell = readFileSync(new URL("./WorkspaceScreen.svelte", import.meta.url), "utf8");
  expect(shell).toContain('canOpenAdminConsole && currentWorkspace?.slug === slug');
  expect(shell).toMatch(/\{:else if page === "billing"\}[\s\S]*?<WorkspaceBillingScreen[\s\S]*?canManage=\{canOpenBilling\}/u);
});

test("账单历史保留恢复计费前的退款和收据入口，仅门户授权者可进入", () => {
  const transactions = ["14:37", "13:51"].map((time, i) => ({
    ...bound.billing.transactions[0]!, id: "txn_hidden_" + i, occurredAt: "2026-11-28T" + time + ":00Z",
    status: i ? "refunded" : "partially_refunded",
  }));
  const history = (canManageSubscription: boolean) => render(Details, { props: {
    copy: billingZh, languageTag: "zh-CN", workspaceName: "Fixture",
    state: { kind: "ready", billing: { canManageSubscription, transactions,
      subscription: { ...bound.billing.subscription, currentPeriodStart: transactions[0]!.occurredAt } } },
  } }).body;
  const html = history(true);
  expect(html).toContain("账单历史");
  expect(html).toContain("13:51:00Z");
  expect(html).toMatch(/部分退款[\s\S]*已退款/u);
  expect(html).not.toMatch(/txn_hidden|partially_refunded/u);
  expect(html).toContain("在客户门户查看收据");
  expect(history(false)).not.toContain("在客户门户查看收据");
});

test("到期的成员仍能核对共享额度；管理员保留工作区升级与导出指引", () => {
  const trial = {
    state: "ended", remainingSeconds: 0, endsAt: "2026-01-10T00:00:00Z",
    collections: [{ key: "internal", label: "synthetic-only" }], allowance: 100,
    retention: "private-label", reminder: false, fixture: false,
  };
  const renderLimit = (admin: boolean, current = trial) => render(Details, { props: {
    canManage: admin, slug: "example", trial: current, aiCredits: 0, transcription: null,
    state: admin ? { kind: "ready", billing: { subscription: null, transactions: [], canManageSubscription: false } }
      : { kind: "forbidden" }, copy: billingZh, languageTag: "zh-CN", workspaceName: "Fixture",
  } }).body.replaceAll(/<!--.*?-->/gu, "");
  const soon = renderLimit(true, { ...trial, state: "active", remainingSeconds: 1200 });
  expect(soon).toContain("20 分钟");
  expect(soon).not.toContain("1 小时");
  const member = renderLimit(false);
  expect(member).toContain("试用已到期");
  expect(member).toContain("已保存的数据仍可查看");
  expect(member).toContain("请联系工作区管理员");
  expect(member).not.toMatch(/synthetic-only|private-label|100|href=|升级此工作区/);
  const admin = renderLimit(true);
  expect(admin).toContain("导出业务数据");
  expect(admin).toContain(trialFormat("zh").datetime(trial.endsAt));
  expect(member).not.toContain(trialFormat("zh").datetime(trial.endsAt));
  const active = renderLimit(true, { ...trial, state: "active", remainingSeconds: 86400 });
  expect(active).toContain("共享 Pro 试用");
  expect(active).toContain(trialFormat("zh").datetime(trial.endsAt));
  expect(renderLimit(false, { ...trial, state: "active", remainingSeconds: 86400 })).not.toContain(trialFormat("zh").datetime(trial.endsAt));
  expect(admin).toContain('href="/w/example/admin"');
  expect(renderLimit(true, { ...trial, state: "converted" })).not.toContain("试用已到期");
  expect(renderLimit(true, { ...trial, state: "active" })).toContain("试用已到期");
});

test("无托管转录时仍显示 AI 可用额与下一步；未知不当成耗尽", () => {
  const renderCredits = (aiCredits: number | null) => render(Details, { props: {
    state: { kind: "forbidden" }, copy: billingZh, languageTag: "zh-CN", workspaceName: "Fixture",
    transcription: null, aiCredits,
  } }).body.replaceAll(/<!--.*?-->/gu, "");
  expect(renderCredits(0)).toContain("不能开始需要扣费的 AI 任务");
  expect(renderCredits(0)).toContain("可用 0");
  expect(renderCredits(3)).toContain("可用 3");
  expect(renderCredits(3)).not.toContain("不能开始");
  expect(renderCredits(null)).not.toMatch(/可用 0|不能开始/);
});


test("真实渲染：已核实的首购等待不显示未绑定、二次购买或试用到期后的升级提示", () => {
  const state = { kind: "ready", billing: { subscription: null, transactions: [], canManageSubscription: false } } satisfies BillingState;
  const trial = { state: "ended", remainingSeconds: 0, endsAt: "", allowance: 0,
    collections: [], reminder: false, retention: "", fixture: true };
  const paymentOrder = `txn_${"r".repeat(26)}`;
  for (const [copy, languageTag] of [[billingZh, "zh-CN"], [billingEn, "en-US"]] as const) {
    const props = { copy, languageTag, workspaceName: "Fixture", slug: "fixture", state, canManage: true, trial };
    const body = (paymentPhase: "none" | "checking" | "pending" | "support" | "unavailable" | "activated") =>
      render(Details, { props: { ...props, paymentPhase, paymentOrder } }).body;
    expect(body("none")).toContain(copy.unbound);
    expect(body("none")).toContain(copy.upgradeWorkspace);
    expect(body("checking")).not.toContain(copy.paymentReturn.pending);
    for (const phase of ["checking", "pending", "support", "unavailable"] as const) {
      expect(body(phase)).not.toContain(copy.unbound);
      expect(body(phase)).not.toContain(copy.upgradeWorkspace);
      expect(body(phase)).not.toContain(languageTag.startsWith("zh") ? "试用已结束" : "Your trial has ended");
    }
    expect(body("pending")).toContain(copy.paymentReturn.pending);
    expect(body("pending")).toContain(copy.paymentReturn.noRepeat);
    expect(body("support")).toContain(copy.paymentReturn.contact);
    expect(body("support")).toContain(copy.paymentReturn.copy);
    expect(body("support")).toContain(paymentOrder);
    expect(body("activated")).toContain(copy.paymentReturn.activated);
    const forbidden = render(Details, { props: { ...props, state: { kind: "forbidden" }, paymentPhase: "support", paymentOrder } }).body;
    expect(forbidden).not.toContain(paymentOrder);
  }
});


test("实际渲染只在已启用时直达当前工作区；成员与待核对付款不显示新单链接", () => {
  const state = { kind: "ready", billing: { subscription: null, transactions: [], canManageSubscription: false } } satisfies BillingState;
  const props = { copy: billingEn, languageTag: "en-US", workspaceName: "Fixture", slug: "fixture", state };
  const draw = (overrides: Record<string, unknown>) => render(Details, { props: { ...props, ...overrides } }).body;
  const eligible = draw({ canManage: true, directCheckout: "available", checkoutPlans: ["team_usd_monthly", "business_cny_annual_once"] });
  expect(eligible).toContain("49.00");
  expect(eligible).toContain("3,280.00");
  expect(eligible).toContain('href="/w/fixture/admin#workspace-checkout"');
  expect(eligible).not.toContain("maplayer.top/pricing");
  const blocked = draw({ canManage: false, directCheckout: "available" });
  expect(blocked).toContain(billingEn.contactWorkspaceAdmin);
  expect(blocked).not.toContain("admin#workspace-checkout");
  expect(draw({ canManage: true, directCheckout: "disabled" })).not.toContain("admin#workspace-checkout");
  const pending = draw({ canManage: true, directCheckout: "available", paymentPhase: "checking" });
  expect(pending).not.toContain("admin#workspace-checkout");
  expect(pending).not.toContain(billingEn.unbound);
});
