import { expect, test } from "bun:test";
import { RecordId } from "surrealdb";
import { createLegacyCreditorPresence, readLegacyCreditorWitness, type LegacyCreditorPresence } from "./legacy-creditor-presence";

test("仅面板打开读取，非旧值更新不带来额外查询，见证消失合并重查", async () => {
  let calls = 0;
  let actual: string | null = null;
  const presence = createLegacyCreditorPresence(async () => { calls++; return actual; }, 10);
  const observed: LegacyCreditorPresence[] = [];
  await Bun.sleep(25);
  expect(calls).toBe(0);
  const stop = presence.watch(value => observed.push(value));
  await Bun.sleep(25);
  expect(observed).toEqual([null, false]);
  for (let i = 0; i < 100; i++) presence.committedRow(`creditor_roster:row${i}`, "person");
  await Bun.sleep(25);
  expect(calls).toBe(1);
  actual = "creditor_roster:history";
  presence.committedRow("creditor_roster:history", "individual");
  expect(observed.at(-1)).toBe(true);
  for (let i = 0; i < 100; i++) presence.committedRow(`creditor_roster:row${i}`, "person");
  await Bun.sleep(25);
  expect(calls).toBe(1);
  actual = null;
  presence.committedRow("creditor_roster:history", undefined, true);
  for (let i = 0; i < 100; i++) presence.committedRow(`creditor_roster:row${i}`, "person");
  await Bun.sleep(25);
  expect(calls).toBe(2);
  expect(observed.slice(-2)).toEqual([null, false]);
  stop();
  presence.invalidate();
  await Bun.sleep(25);
  expect(calls).toBe(2);
  presence.close();
});

test("连接暂停/关闭和乱序回包不泄入当前观察；读失败保持未知且不定时重试", async () => {
  const old = Promise.withResolvers<string | null>();
  let calls = 0;
  const presence = createLegacyCreditorPresence(() => {
    calls++;
    if (calls === 1) return old.promise;
    if (calls === 2) return Promise.reject(new Error("offline"));
    return Promise.resolve(null);
  }, 10);
  const observed: LegacyCreditorPresence[] = [];
  const stop = presence.watch(value => observed.push(value));
  await Bun.sleep(25);
  presence.pause();
  presence.resume();
  old.resolve("creditor_roster:stale-old");
  await Bun.sleep(30);
  expect(calls).toBe(2);
  expect(observed).toEqual([null]);
  await Bun.sleep(50);
  expect(calls).toBe(2);
  presence.invalidate();
  await Bun.sleep(25);
  expect(observed).toEqual([null, false]);
  stop();
  presence.close();
});

test("非空畸形、错误表或非 ID 回包严格未知，不显示历史也不谎称不存在", async () => {
  expect(readLegacyCreditorWitness([])).toBeNull();
  expect(readLegacyCreditorWitness([{ id: new RecordId("creditor_roster", "history") }])).toBe("creditor_roster:history");
  for (const invalid of [null, {}, [{}], [{ id: null }], [{ id: {} }], [{ id: 123 }], [{ id: "creditor_roster:" }],
    [{ id: "other_table:history" }], [{ id: "creditor_roster:a" }, { id: "creditor_roster:b" }]]) {
    expect(readLegacyCreditorWitness(invalid)).toBeUndefined();
  }
  let calls = 0, response: unknown = [{ id: "other_table:history" }];
  const presence = createLegacyCreditorPresence(async () => { calls++; return readLegacyCreditorWitness(response); }, 10);
  const observed: LegacyCreditorPresence[] = [];
  const stop = presence.watch(value => observed.push(value));
  await Bun.sleep(25);
  expect(observed).toEqual([null]);
  await Bun.sleep(25);
  expect(calls).toBe(1);
  response = [];
  presence.committedRow("other_table:history", "individual");
  await Bun.sleep(25);
  expect(observed).toEqual([null, false]);
  expect(calls).toBe(2);
  stop(); presence.close();
});
