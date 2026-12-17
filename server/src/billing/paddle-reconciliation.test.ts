import { expect, mock, test } from "bun:test";
import { createOpsAlerter } from "../ops-alert/ops-alert";
import { reconcilePaddleNotifications, runManualPaddleReconciliation, startPaddleReconciliationLoop } from "./paddle-reconciliation";

const sandbox = { environment: "sandbox", apiKey: "fixture" } as const;
const noStaleEntitlements = async () => 0;
const now = Date.parse("2026-12-04T09:00:00Z");
const paddleId = (prefix: string, suffix: string) => `${prefix}_${suffix.padStart(26, "0")}`;
const destination = paddleId("ntfset", "1");
const otherDestination = paddleId("ntfset", "2");
const target = {
  id: destination,
  type: "url",
  active: true,
  traffic_source: "platform",
  destination: "https://fixture.example/api/billing/paddle/webhook",
};

function page(data: unknown[], next?: string) {
  return Response.json({ data, meta: { pagination: { has_more: !!next, next } } });
}

function notice(event: string, notification: string, occurred_at = "2026-12-01T00:00:00Z", setting = destination) {
  return {
    id: paddleId("ntf", notification), notification_setting_id: setting,
    payload: { event_id: paddleId("evt", event), occurred_at, data: { personal: "fixture" } },
  };
}

test("只读分页获取本站通知，按 7 天窗口、环境及 event_id 对账，并给出重放 ID", async () => {
  const missing = mock(() => {});
  const loadRecorded = mock(async () => [paddleId("evt", "1")]);
  const fetcher = mock(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe("https://sandbox-api.paddle.com");
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer fixture");
    if (url.pathname === "/notification-settings") {
      return page([target, { ...target, id: otherDestination, traffic_source: "simulation" }]);
    }
    expect(url.pathname).toBe("/notifications");
    expect(url.searchParams.get("notification_setting_id")).toBe(destination);
    expect(url.searchParams.get("from")).toBe("2026-11-27T09:00:00.000Z");
    expect(url.searchParams.get("to")).toBe("2026-12-04T09:00:00.000Z");
    if (url.searchParams.has("after")) {
      expect(url.searchParams.get("after")).toBe("fixture-cursor");
      return page([
        notice("2", "3"), notice("3", "4", "2026-11-27T08:59:59Z"), notice("4", "5", "2026-12-04T08:59:00Z"),
        notice("5", "6", undefined, otherDestination),
      ]);
    }
    return page([notice("1", "1"), notice("2", "2")], "https://sandbox-api.paddle.com/notifications?after=fixture-cursor");
  });

  const signal = new AbortController().signal;
  await reconcilePaddleNotifications(sandbox, signal, { fetcher, now: () => now, loadRecorded, onMissing: missing });
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(loadRecorded).toHaveBeenCalledTimes(1);
  expect(loadRecorded).toHaveBeenCalledWith("sandbox", [paddleId("evt", "1"), paddleId("evt", "2")], signal);
  expect(missing).toHaveBeenCalledTimes(1);
  expect(missing).toHaveBeenCalledWith("sandbox", { event_id: paddleId("evt", "2"), notification_id: paddleId("ntf", "2") });
});

test("replay 后原通知与新通知同 event_id 并存：已入库即不误报缺失", async () => {
  // 2026-12-15 生产漂移演练实证路径：replay 产生新 notification_id 但 event_id 不变，
  // 对账按 event_id 匹配——本地已入库（无论哪次投递入库的）即视为无漂移。
  const missing = mock(() => {});
  const loadRecorded = mock(async () => [paddleId("evt", "1")]);
  const fetcher = mock(async (url: URL) => {
    if (url.pathname === "/notification-settings") return page([target]);
    // 同一 event 的原始通知（ntf 1）与 replay 通知（ntf 9）同时出现在通知日志。
    return page([notice("1", "1"), notice("1", "9")]);
  });
  const signal = new AbortController().signal;
  const missingEvents = await reconcilePaddleNotifications(sandbox, signal, { fetcher, now: () => now, loadRecorded, onMissing: missing });
  expect(missingEvents).toEqual([]);
  expect(missing).not.toHaveBeenCalled();
  // 同一 event_id 只核对一次（去重），且核对的是 event_id 不是 notification_id。
  expect(loadRecorded).toHaveBeenCalledTimes(1);
  expect(loadRecorded).toHaveBeenCalledWith("sandbox", [paddleId("evt", "1")], signal);
});

test("拒绝跨域分页及不明确的通知目标", async () => {
  const config = { ...sandbox, environment: "production" } as const;
  const signal = new AbortController().signal;
  const fetcher = mock(async (url: URL) => {
    expect(url.origin).toBe("https://api.paddle.com");
    return page([target], "https://sandbox-api.paddle.com/notification-settings?after=fixture");
  });
  await expect(reconcilePaddleNotifications(config, signal, { fetcher })).rejects.toThrow("分页游标无效");
  expect(fetcher).toHaveBeenCalledTimes(1);

  const ambiguous = mock(async () => page([target, { ...target, id: otherDestination }]));
  await expect(reconcilePaddleNotifications(config, signal, { fetcher: ambiguous })).rejects.toThrow("未能唯一识别");
  expect(ambiguous).toHaveBeenCalledTimes(1);
});

test("未配置时不请求 Paddle；关停时取消在途请求且不产生告警", async () => {
  const fetcher = mock((_url: URL, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  }));
  const onError = mock(() => {});
  const failureAlert = mock(async () => {});
  expect(startPaddleReconciliationLoop({}, { fetcher })).toBeUndefined();
  expect(startPaddleReconciliationLoop(sandbox, { fetcher })).toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
  const loop = startPaddleReconciliationLoop({ ...sandbox, webhookSecret: "fixture" }, {
    fetcher, onError, failureAlert, countStaleEntitlements: noStaleEntitlements,
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  loop?.stop();
  expect(fetcher.mock.calls[0]?.[1].signal?.aborted).toBe(true);
  await Promise.resolve();
  expect(onError).not.toHaveBeenCalled();
  expect(failureAlert).not.toHaveBeenCalled();
});

test("对账发现缺失时按环境汇总发出一条告警；告警外发失败不影响对账循环", async () => {
  const fetcher = mock(async (url: URL) => url.pathname === "/notification-settings"
    ? page([target])
    : page([notice("1", "1"), notice("2", "2"), notice("3", "3")]));
  const loadRecorded = mock(async () => [paddleId("evt", "1")]);
  const onMissing = mock(() => {});
  const onError = mock(() => {});
  // 告警外发失败是异步事件——用 mock 就位 promise 等明确事件，不用计次轮询碰运气
  const logged = Promise.withResolvers<void>();
  const logError = mock(() => { logged.resolve(); });
  const send = mock(async () => { throw new Error("webhook down"); });
  const alert = mock(createOpsAlerter({ senders: [{ name: "fixture", send }], dedupeMs: 60_000, logError }));
  const loop = startPaddleReconciliationLoop(
    { ...sandbox, webhookSecret: "fixture" },
    { fetcher, now: () => now, loadRecorded, onMissing, onError, alert, countStaleEntitlements: noStaleEntitlements },
  );
  await logged.promise;
  loop?.stop();
  expect(onMissing).toHaveBeenCalledTimes(2);
  expect(onError).not.toHaveBeenCalled();
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert).toHaveBeenCalledWith({
    key: "paddle-reconciliation:missing-events:sandbox",
    severity: "critical",
    title: "Paddle 对账发现本地缺少事件",
    detail: {
      environment: "sandbox",
      count: 2,
      event_ids: [paddleId("evt", "2"), paddleId("evt", "3")],
      notification_ids: [paddleId("ntf", "2"), paddleId("ntf", "3")],
    },
  });
  expect(logError).toHaveBeenCalledWith("[ops-alert] 告警发送失败", {
    key: "paddle-reconciliation:missing-events:sandbox", sender: "fixture", reason: "webhook down",
  });
});

test("对账无缺失时不告警", async () => {
  const fetcher = mock(async (url: URL) => url.pathname === "/notification-settings" ? page([target]) : page([notice("1", "1")]));
  const alert = mock(async () => {});
  const missing = await reconcilePaddleNotifications(sandbox, new AbortController().signal, {
    fetcher, now: () => now, loadRecorded: async () => [paddleId("evt", "1")], alert,
  });
  expect(missing).toEqual([]);
  expect(alert).not.toHaveBeenCalled();
});

test("首次对账失败向公司报告固定原因，不转发响应内容或实际凭据", async () => {
  const failureAlert = mock(async () => {});
  const loadRecorded = mock(async () => []);
  const onError = mock(() => {});
  const missingAlert = mock(async () => {});
  const alerted = Promise.withResolvers<void>();
  failureAlert.mockImplementation(async () => { alerted.resolve(); });
  const loop = startPaddleReconciliationLoop({
    environment: "production", apiKey: "private-fixture", webhookSecret: "other-private-fixture",
  }, {
    fetcher: async () => Response.json({ message: "private-upstream-detail" }, { status: 401 }),
    loadRecorded, onError, failureAlert, alert: missingAlert, countStaleEntitlements: noStaleEntitlements,
  });
  await alerted.promise;
  loop?.stop();
  expect(failureAlert).toHaveBeenCalledTimes(1);
  expect(failureAlert).toHaveBeenCalledWith({
    key: "paddle-reconciliation:scan-failed:production",
    severity: "critical",
    title: "Paddle 通知对账未完成（上游或通知目标）",
    detail: { environment: "production" },
  });
  expect(onError).toHaveBeenCalledWith("upstream_or_destination");
  expect(loadRecorded).not.toHaveBeenCalled();
  expect(missingAlert).not.toHaveBeenCalled();
});

test("对账失败出口抛错不会形成未处理拒绝", async () => {
  const alerted2 = Promise.withResolvers<void>();
  const failureAlert = mock(async () => {
    alerted2.resolve();
    throw new Error("private-alert-transport-detail");
  });
  const loop = startPaddleReconciliationLoop({ ...sandbox, webhookSecret: "fixture" }, {
    fetcher: async () => { throw new DOMException("private-connection-detail", "TimeoutError"); },
    onError: () => {}, failureAlert, countStaleEntitlements: noStaleEntitlements,
  });
  await alerted2.promise;
  loop?.stop();
  expect(failureAlert).toHaveBeenCalledWith({
    key: "paddle-reconciliation:scan-failed:sandbox",
    severity: "warning",
    title: "Paddle 通知对账未完成（超时）",
    detail: { environment: "sandbox" },
  });
});

test("权益指针对账独立于 Paddle 通知对账，只向公司发送计数", async () => {
  const delivered = Promise.withResolvers<void>();
  const failureAlert = mock(async (alert: { key: string }) => {
    if (alert.key === "paddle-reconciliation:stale-entitlements") delivered.resolve();
  });
  const loop = startPaddleReconciliationLoop({ ...sandbox, webhookSecret: "fixture" }, {
    fetcher: async () => Response.json({}, { status: 503 }),
    onError: () => {},
    countStaleEntitlements: async () => 2,
    failureAlert,
  });
  try {
    await delivered.promise;
    expect(failureAlert).toHaveBeenCalledWith({
      key: "paddle-reconciliation:stale-entitlements",
      severity: "critical",
      title: "Paddle 对账发现无有效绑定的付费权益指针",
      detail: { count: 2 },
    });
  } finally {
    loop?.stop();
  }
});

test("权益指针查询失败时报告扫描未完成，不当成无漂移", async () => {
  const delivered = Promise.withResolvers<void>();
  const failureAlert = mock(async () => delivered.resolve());
  const loop = startPaddleReconciliationLoop({ ...sandbox, webhookSecret: "fixture" }, {
    fetcher: async (url: URL) => page(url.pathname === "/notification-settings" ? [target] : []),
    countStaleEntitlements: async () => { throw new Error("private-storage-detail"); },
    failureAlert,
  });
  try {
    await delivered.promise;
    expect(failureAlert).toHaveBeenCalledTimes(1);
    expect(failureAlert).toHaveBeenCalledWith({
      key: "paddle-reconciliation:entitlement-scan-failed",
      severity: "warning",
      title: "Paddle 权益指针对账未完成",
    });
  } finally {
    loop?.stop();
  }
});

test("手动对账：缺失事件同步返回明细并告警，权益扫描零漂移不告警", async () => {
  const alerts: unknown[] = [];
  const failures: unknown[] = [];
  const loadRecorded = mock(async () => [paddleId("evt", "1")]);
  const fetcher = mock(async (url: URL) => {
    if (url.pathname === "/notification-settings") return page([target]);
    return page([notice("1", "1"), notice("2", "2")]);
  });
  const signal = new AbortController().signal;
  const summary = await runManualPaddleReconciliation(sandbox, signal, {
    fetcher, now: () => now, loadRecorded,
    countStaleEntitlements: noStaleEntitlements,
    alert: async (a) => { alerts.push(a); },
    failureAlert: async (a) => { failures.push(a); },
  });
  expect(summary.environment).toBe("sandbox");
  expect(summary.notifications).toMatchObject({ status: "ok", alerted: true });
  if (summary.notifications.status !== "ok") throw new Error("unexpected");
  expect(summary.notifications.missing).toEqual([{ event_id: paddleId("evt", "2"), notification_id: paddleId("ntf", "2") }]);
  expect(summary.entitlements).toEqual({ status: "ok", stale: 0, alerted: false });
  expect(alerts).toHaveLength(1);
  expect((alerts[0] as { key: string }).key).toBe("paddle-reconciliation:missing-events:sandbox");
  expect(failures).toHaveLength(0);
});

test("手动对账：扫描失败绝不报成零漂移——失败侧告警且摘要标 failed", async () => {
  const failures: unknown[] = [];
  const fetcher = mock(async () => { throw new Error("upstream boom"); });
  const signal = new AbortController().signal;
  const summary = await runManualPaddleReconciliation(sandbox, signal, {
    fetcher, now: () => now, loadRecorded: async () => [],
    countStaleEntitlements: noStaleEntitlements,
    failureAlert: async (a) => { failures.push(a); },
  });
  expect(summary.notifications).toMatchObject({ status: "failed", reason: "request_or_storage", alerted: true });
  expect(failures).toHaveLength(1);
  expect((failures[0] as { key: string }).key).toBe("paddle-reconciliation:scan-failed:sandbox");
});

test("手动对账：权益指针漂移计数告警含 trigger=manual", async () => {
  const failures: unknown[] = [];
  const fetcher = mock(async (url: URL) => {
    if (url.pathname === "/notification-settings") return page([target]);
    return page([]);
  });
  const signal = new AbortController().signal;
  const summary = await runManualPaddleReconciliation(sandbox, signal, {
    fetcher, now: () => now, loadRecorded: async () => [],
    countStaleEntitlements: async () => 3,
    failureAlert: async (a) => { failures.push(a); },
  });
  expect(summary.entitlements).toEqual({ status: "ok", stale: 3, alerted: true });
  const staleAlert = failures.find((a) => (a as { key: string }).key === "paddle-reconciliation:stale-entitlements") as { detail: { trigger: string } } | undefined;
  expect(staleAlert?.detail.trigger).toBe("manual");
});
