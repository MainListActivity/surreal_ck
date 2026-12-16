import { expect, mock, test } from "bun:test";
import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { createHostedTranscriptionQuotaFactory, HostedTranscriptionQuota, invalidateHostedTranscriptionQuotas } from "./hosted-transcription-quota";

test("旧路径不缓存；同一连接发现托管历史后查库失败不再放行", async () => {
  const targets = [{ id: new RecordId("workspace", "fixture"), db_name: "ws_fixture" }];
  let result: unknown[] | Error = [undefined, undefined, undefined, undefined, { targets, trials: [], sources: [], history: [] }];
  const query = mock(() => ({ collect: async () => {
    if (result instanceof Error) throw result;
    return result;
  } }) as ReturnType<SurrealSession["query"]>);
  const quota = new HostedTranscriptionQuota("ws_fixture", async () => ({ query }));

  expect(await quota.take(1)).toBe(true);
  result = [undefined, undefined, undefined, undefined, { targets, trials: [], sources: [], history: [targets[0]!.id] }];
  expect(await quota.take(1)).toBe(false);
  result = new Error("fixture database outage");
  await expect(quota.take(1)).rejects.toThrow("fixture database outage");
  expect(query).toHaveBeenCalledTimes(3);
});

function quotaFixture() {
  const anchor = Date.parse("2026-12-01T00:00:00Z");
  let elapsed = 0;
  let active = true;
  let validFor = 30 * 86_400_000;
  let hold: Promise<void> | undefined;
  let onLookup: (() => void) | undefined;
  const lookups: string[][] = [];
  const at = (offset: number) => new DateTime(new Date(anchor + offset).toISOString());
  const query = ((sql: string, bindings: { workspaces?: string[] }) => {
    if (bindings.workspaces) {
      const workspaces = bindings.workspaces;
      lookups.push(workspaces);
      const targets = workspaces.map(workspace => ({ id: new RecordId("workspace", workspace), db_name: workspace }));
      const sources = active ? targets.map(({ id, db_name }) => ({
        workspace: id, subscription: new RecordId("quota_subscription", db_name),
        start: at(-86_400_000), end: at(30 * 86_400_000), effective_until: at(validFor), seat_quantity: 1, hours: 5,
      })) : [];
      const history = active ? [] : targets.map(({ id }) => id);
      const barrier = hold;
      onLookup?.();
      return { collect: async () => { await barrier; return [undefined, undefined, undefined, undefined, { targets, sources, history, trials: [] }]; } };
    }
    return { retry: () => ({ collect: async () => sql.includes("LET $used") ? [{ taken: 80_000, remaining: 288_000_000 }] : [] }) };
  }) as SurrealSession["query"];
  const factory = createHostedTranscriptionQuotaFactory({
    system: async () => ({ query }), now: () => new Date(anchor + elapsed), ticks: () => elapsed,
  });
  return {
    factory, lookups,
    advance(ms: number) { elapsed += ms; },
    expireIn(ms: number) { validFor = elapsed + ms; },
    revoke() { active = false; },
    holdLookup(barrier?: Promise<void>, started?: () => void) { hold = barrier; onLookup = started; },
  };
}

test("不同工作区同批读回，同工作区最多复用一帧", async () => {
  const fixture = quotaFixture();
  const a = fixture.factory("ws_a");
  const b = fixture.factory("ws_b");
  expect(await Promise.all([a.take(1_600), b.take(1_600)])).toEqual([true, true]);
  expect(fixture.lookups).toEqual([["ws_a", "ws_b"]]);
  fixture.revoke();
  expect(await fixture.factory("ws_a").take(1_600)).toBe(true);
  expect(await a.take(1_600)).toBe(false);
  expect(fixture.lookups).toEqual([["ws_a", "ws_b"], ["ws_a"]]);
});

test("漏收事件时缓存最多有效一个帧周期，超长帧也需要回源", async () => {
  const fixture = quotaFixture();
  const a = fixture.factory("ws_a");
  const b = fixture.factory("ws_b");
  expect(await Promise.all([a.take(1_600), b.take(1_600)])).toEqual([true, true]);
  fixture.revoke();
  expect(await b.take(1_601)).toBe(false);
  fixture.advance(100);
  expect(await a.take(1_600)).toBe(false);
});

test("在订阅截止时停用，缓存期限也受权益截止约束", async () => {
  const fixture = quotaFixture();
  fixture.expireIn(12);
  const quota = fixture.factory("ws_a");
  expect(await quota.take(1_600)).toBe(true);
  fixture.advance(12);
  expect(await quota.take(1_600)).toBe(false);
});

test("已预留的帧在派发时仍检查时限并且许可只消费一次", async () => {
  const fixture = quotaFixture();
  const quota = fixture.factory("ws_a");
  const first = (await quota.prepareFrame(1_600))!;
  expect(first.ok && first.consume()).toBe(true);
  expect(first.ok && first.consume()).toBe(false);
  const pending = (await quota.prepareFrame(1_600))!;
  fixture.advance(100);
  expect(pending.ok && pending.consume()).toBe(false);
});

test("拒付信号使已缓存和在途的许可都失效", async () => {
  const fixture = quotaFixture();
  const cached = fixture.factory("ws_cached");
  expect(await cached.take(1_600)).toBe(true);
  const started = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  fixture.holdLookup(unblock.promise, started.resolve);
  const pending = fixture.factory("ws_pending").take(1_600);
  await started.promise;
  fixture.revoke();
  fixture.holdLookup();
  invalidateHostedTranscriptionQuotas();
  unblock.resolve();
  expect(await pending).toBe(false);
  expect(await cached.take(1_600)).toBe(false);
});
