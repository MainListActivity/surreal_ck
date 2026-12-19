import { expect, test } from "bun:test";
import {
  QuotaLoopErrorAggregator,
  stableQuotaLoopErrorSignature,
} from "./loop-error-aggregator";

type Event = Readonly<{
  level: "error" | "info";
  message: string;
  fields: Readonly<Record<string, unknown>>;
}>;

function sink(events: Event[]) {
  return {
    error(message: string, fields: Readonly<Record<string, unknown>>) {
      events.push({ level: "error", message, fields });
    },
    info(message: string, fields: Readonly<Record<string, unknown>>) {
      events.push({ level: "info", message, fields });
    },
  };
}

test("相同 loop 和稳定错误签名按间隔聚合，恢复一次性给出完整窗口", () => {
  let now = Date.parse("2026-12-19T00:00:00.000Z");
  const events: Event[] = [];
  const aggregator = new QuotaLoopErrorAggregator({
    now: () => now,
    intervalMs: 5_000,
    sink: sink(events),
  });
  const error = { code: "database_unavailable", message: "private row details" };

  aggregator.failure("operator-intents", error);
  expect(events).toHaveLength(1);
  expect(events[0]?.message).toBe("[quota] runtime loop failed");
  expect(events[0]?.fields).toMatchObject({
    loop: "operator-intents",
    signature: "code:database_unavailable",
    count: 1,
    firstAt: "2026-12-19T00:00:00.000Z",
    lastAt: "2026-12-19T00:00:00.000Z",
  });

  now += 1_000;
  aggregator.failure("operator-intents", {
    code: "database_unavailable",
    message: "a different private row",
  });
  expect(events).toHaveLength(1);

  now += 4_000;
  aggregator.failure("operator-intents", error);
  expect(events).toHaveLength(2);
  expect(events[1]?.message).toBe("[quota] runtime loop still failing");
  expect(events[1]?.fields).toMatchObject({
    count: 3,
    firstAt: "2026-12-19T00:00:00.000Z",
    lastAt: "2026-12-19T00:00:05.000Z",
  });

  now += 100;
  aggregator.failure("operator-intents", error);
  aggregator.recovered("operator-intents");
  expect(events).toHaveLength(3);
  expect(events[2]?.message).toBe("[quota] runtime loop recovered");
  expect(events[2]?.fields).toMatchObject({
    loop: "operator-intents",
    signature: "code:database_unavailable",
    count: 4,
    firstAt: "2026-12-19T00:00:00.000Z",
    lastAt: "2026-12-19T00:00:05.100Z",
  });

  aggregator.recovered("operator-intents");
  expect(events).toHaveLength(3);
});

test("loop 和错误签名隔离，其他错误恢复不影响正在失败的 loop", () => {
  let now = 1_000;
  const events: Event[] = [];
  const aggregator = new QuotaLoopErrorAggregator({
    now: () => now,
    intervalMs: 10,
    sink: sink(events),
  });

  aggregator.failure("provider-events", new Error("not logged"));
  aggregator.failure("provider-events", { code: "conflict", message: "not logged" });
  aggregator.failure("paddle-events", { code: "conflict", message: "not logged" });
  expect(events).toHaveLength(3);

  aggregator.recovered("provider-events");
  expect(events).toHaveLength(5);
  expect(events[3]?.message).toBe("[quota] runtime loop recovered");
  expect(events[4]?.message).toBe("[quota] runtime loop recovered");
  expect(events[3]?.fields).toMatchObject({ loop: "provider-events", count: 1 });
  expect(events[4]?.fields).toMatchObject({
    loop: "provider-events",
    signature: "code:conflict",
    count: 1,
  });

  aggregator.recovered("paddle-events");
  expect(events).toHaveLength(6);
  expect(events[5]?.fields).toMatchObject({ loop: "paddle-events", count: 1 });
});

test("错误签名不包含错误消息，非法 code 被归一化", () => {
  expect(stableQuotaLoopErrorSignature({
    code: "quota_conflict",
    message: "workspace=secret id=123",
  })).toBe("code:quota_conflict");
  expect(stableQuotaLoopErrorSignature({
    code: "contains spaces and user data",
  })).toBe("code:unknown");
  expect(stableQuotaLoopErrorSignature(new Error("customer details"))).toBe("name:Error");
  expect(stableQuotaLoopErrorSignature(null)).toBe("type:object");
});
