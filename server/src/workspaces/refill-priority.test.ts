import { expect, test } from "bun:test";
import { RefillPriority } from "./refill-priority";

test("两个用户排队或开通时，补池在事务边界暂停，最后一个用户完成后继续", async () => {
  const priority = new RefillPriority();
  const leaveFirst = priority.enter();
  const leaveSecond = priority.enter();
  let resumed = false;
  const pending = priority.wait(undefined, async () => {}, 1).then(() => { resumed = true; });
  leaveFirst();
  leaveFirst();
  await Bun.sleep(10);
  expect(resumed).toBe(false);
  leaveSecond();
  await pending;
  expect(resumed).toBe(true);
  expect(priority.busy).toBe(false);
});

test("暂停中关机不会继续下一笔迁移", async () => {
  const priority = new RefillPriority();
  const controller = new AbortController();
  const leave = priority.enter();
  const pending = priority.wait(controller.signal, async () => {}, 1);
  controller.abort(new Error("stopping"));
  leave();
  await expect(pending).rejects.toThrow("stopping");
});

test("备份期间后台等待，前台可进入和结束，备份结束才续建", async () => {
  let backup = true;
  const priority = new RefillPriority(() => backup);
  const pending = priority.wait(undefined, async () => {}, 1);
  const leave = priority.enter();
  leave();
  expect(priority.busy).toBe(true);
  backup = false;
  await pending;
  expect(priority.busy).toBe(false);
});

test("前台持续繁忙达到暂停上限后，补池继续推进", async () => {
  const priority = new RefillPriority();
  const leave = priority.enter();
  try {
    await expect(priority.wait(undefined, async () => {}, 1, 0)).resolves.toBeGreaterThanOrEqual(0);
  } finally {
    leave();
  }
});

test("备份仍然不会被前台暂停上限打断", async () => {
  let backup = true;
  const priority = new RefillPriority(() => backup);
  const controller = new AbortController();
  const pending = priority.wait(controller.signal, async () => {}, 1, 0);
  setTimeout(() => controller.abort(new Error("stopping backup wait")), 5);
  await expect(pending).rejects.toThrow("stopping backup wait");
  backup = false;
});

test("重叠窗口不累加，连续让行仍受暂停上限约束", async () => {
  let now = 0;
  const priority = new RefillPriority(undefined, () => now);
  priority.deferFor(4000);
  now = 500;
  priority.deferFor(2000);
  await priority.wait(undefined, async () => {}, 1, 0);
  now = 3999;
  expect(priority.busy).toBe(true);
  now++;
  expect(priority.busy).toBe(false);
});
