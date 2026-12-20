import { describe, expect, test } from "bun:test";
import { createTestKitTimerGuard } from "./timer-guard";

describe("test-kit timer guard", () => {
  test("skips an overlapping expiry/renewal round and runs the next round", async () => {
    const events: string[] = [];
    const guard = createTestKitTimerGuard((event, fields) => {
      events.push(`${event}:${fields.name}`);
    });
    const release = Promise.withResolvers<void>();
    let executions = 0;

    const first = guard.run("expiry", async () => {
      executions += 1;
      await release.promise;
    });
    await Bun.sleep(0);

    expect(await guard.run("monitor-renewal", async () => {
      executions += 1;
    })).toBe(false);
    expect(executions).toBe(1);
    expect(events).toEqual(["skipped:monitor-renewal"]);

    release.resolve();
    await expect(first).resolves.toBe(true);
    expect(await guard.run("monitor-renewal", async () => {
      executions += 1;
    })).toBe(true);
    expect(executions).toBe(2);
  });

  test("releases the guard after a failed round", async () => {
    const guard = createTestKitTimerGuard();
    await expect(guard.run("expiry", async () => {
      throw new Error("fixture failure");
    })).rejects.toThrow("fixture failure");

    let executed = false;
    await expect(guard.run("monitor-renewal", async () => {
      executed = true;
    })).resolves.toBe(true);
    expect(executed).toBe(true);
    expect(guard.isRunning()).toBe(false);
  });
});
