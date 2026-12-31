import { expect, test } from "bun:test";
import { RecoveryWindow } from "./recovery-window";

test("多人掉线共用 46 次调度上限，重复掉线不延长，恢复后稳态无附加请求", () => {
  const w = new RecoveryWindow();
  expect(w.interval(0)).toBeUndefined();
  expect(w.interrupt("a", 0)).toBe(true);
  expect(w.interrupt("b", 0)).toBe(false);
  expect(w.interrupt("c", 0)).toBe(false);
  let now = 0;
  let ticks = 0;
  while (now < 70_000) {
    expect(w.interrupt("b", now)).toBe(false);
    const delay = w.interval(now)!;
    expect(delay).toBe(now < 50_000 ? 1250 : now < 60_000 ? 2500 : 5000);
    now += delay;
    ticks++;
  }
  expect(ticks).toBe(46);
  expect(w.interval(now)).toBe(10_000);
  w.connected("a");
  w.connected("b");
  w.connected("c");
  expect(w.interval(now)).toBeUndefined();
  expect(w.interrupt("c", now)).toBe(false);
  expect(w.interval(now)).toBe(10_000);
});

test("不同成员的离开和重入不互相清除状态", () => {
  const w = new RecoveryWindow();
  w.missing("a", true, 10);
  w.missing("b", true, 10);
  w.missing("c", false, 10);
  w.present("a");
  w.connected("a");
  expect(w.notices(20)).toEqual([{member:"b",reconnecting:true},{member:"c",reconnecting:false}]);
  expect(w.interval(20)).toBe(1250);
  w.connected("b");
  expect(w.interval(21)).toBeUndefined();
});

test("崩溃或断电没有离会信号，席位到期后最多再提示重连 20 秒", () => {
  const w = new RecoveryWindow();
  w.missing("lost", true, 45_000);
  expect(w.notices(64_999)[0]?.reconnecting).toBe(true);
  expect(w.notices(65_000)[0]?.reconnecting).toBe(false);
});
