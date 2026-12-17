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
