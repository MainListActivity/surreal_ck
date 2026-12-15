import { expect, test } from "bun:test";
import { ProvisioningBudget } from "./provisioning-budget";
import { ProvisioningLeaseLost, serializeProvisioningQueries, startProvisioningHeartbeat } from "./provisioning-lease";

test("续租不会与持有者的模板查询并发", async () => {
  const serialize = serializeProvisioningQueries();
  const template = Promise.withResolvers<void>();
  const order: string[] = [];
  const query = serialize(async () => {
    order.push("template-start");
    await template.promise;
    order.push("template-end");
  });
  const renewal = serialize(async () => { order.push("renew"); });
  await Promise.resolve();
  expect(order).toEqual(["template-start"]);
  template.resolve();
  await Promise.all([query, renewal]);
  expect(order).toEqual(["template-start", "template-end", "renew"]);
});

test.each(["lost CAS", "hung renewal"])("%s：中止当前操作及之后的写入", async failure => {
  const budget = new ProvisioningBudget();
  const stop = startProvisioningHeartbeat(async () => {
    if (failure === "hung renewal") return new Promise<boolean>(() => {});
    return false;
  }, error => budget.loseLease(error), 5);
  try {
    const current = budget.run(signal => new Promise<void>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    await expect(current).rejects.toBeInstanceOf(ProvisioningLeaseLost);
    let dispatched = false;
    await expect(budget.run(async () => { dispatched = true; })).rejects.toBeInstanceOf(ProvisioningLeaseLost);
    expect(dispatched).toBe(false);
  } finally {
    stop();
  }
});
