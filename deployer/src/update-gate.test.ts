import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeliveryUpdateGate } from "./update-gate";

test("暂停领取与新上传，等待已经开始的操作和控制面租约结束", async () => {
  const dir = await mkdtemp(join(tmpdir(), "delivery-gate-"));
  const marker = join(dir, ".update-fence");
  let leased = false;
  let controlOnline = true;
  const gate = createDeliveryUpdateGate(marker, async () => {
    if (!controlOnline) throw new Error("fixture offline");
    return leased;
  });
  const work = Promise.withResolvers<boolean>();
  const inFlight = gate.run(() => work.promise, false);
  try {
    expect(await gate.ready()).toBe(false);
    await writeFile(marker, String(Date.now() + 30_000));
    expect(await gate.run(async () => true, false)).toBe(false);
    expect(await gate.ready()).toBe(false);
    work.resolve(true);
    expect(await inFlight).toBe(true);
    leased = true;
    expect(await gate.ready()).toBe(false);
    leased = false;
    controlOnline = false;
    expect(await gate.ready()).toBe(false);
    controlOnline = true;
    expect(await gate.ready()).toBe(true);
    await rm(marker);
    expect(await gate.run(async () => true, false)).toBe(true);
    expect(await gate.ready()).toBe(false);
    await writeFile(marker, String(Date.now() - 1));
    expect(await gate.run(async () => true, false)).toBe(true);
    expect(await gate.ready()).toBe(false);
  } finally {
    work.resolve(false);
    await rm(dir, { recursive: true, force: true });
  }
});
