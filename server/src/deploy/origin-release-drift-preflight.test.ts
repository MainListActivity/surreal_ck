import { afterEach, describe, expect, test } from "bun:test";
import {
  SERVICE,
  TEST_TIMEOUT_MS,
  cleanupHarnesses,
  currentBasename,
  gateCalls,
  launch,
  makeHarness,
  stageRelease,
  waitTerminal,
} from "./origin-release-harness";

/** schema 漂移预检：迁移执行前扫描，人工类漂移在服务切换前失败。 */

const BRIDGE = { ORIGIN_BRIDGE: "1", ORIGIN_BRIDGE_SETTLE_SEC: "0" };
const t = (name: string, fn: () => Promise<void>) => test(name, fn, TEST_TIMEOUT_MS);

afterEach(cleanupHarnesses);

function indexOfPrefix(calls: string[], prefix: string): number {
  return calls.findIndex((c) => c.startsWith(prefix));
}

describe("origin-release schema 漂移预检", () => {
  t("预检通过：schema-drift-cli 以 --repair-safe 调用且先于桥接 systemd-run", async () => {
    const h = makeHarness();
    const id = "rel-drift-ok";
    stageRelease(h, id, { target: "explicit", filtered: true });
    expect(launch(h, id, { extraEnv: BRIDGE }).exitCode).toBe(0);
    expect((await waitTerminal(h, id)).state).toBe("healthy");
    expect(currentBasename(h)).toBe(id);

    const calls = gateCalls(h);
    const drift = indexOfPrefix(calls, "bun:run");
    const driftCall = calls.filter((c) => c.includes("schema-drift-cli.ts"))[0] ?? "";
    expect(driftCall).toContain("--repair-safe");
    expect(driftCall).toContain("--env-file=");
    expect(drift).toBeGreaterThan(-1);
    // 预检必须先于桥接启动（迁移在桥接启动时执行）
    expect(drift).toBeLessThan(indexOfPrefix(calls, "systemd-run:"));
  });

  t("预检失败（人工类漂移）：发布在服务切换前中止，不启动桥接、不切换 current", async () => {
    const h = makeHarness();
    const id = "rel-drift-fail";
    stageRelease(h, id, { target: "explicit", filtered: true });
    const rc = launch(h, id, { extraEnv: { ...BRIDGE, T_DRIFT_RC: "1" } });
    expect(rc.exitCode).toBe(0); // launcher 后台化，终态看 settle
    const terminal = await waitTerminal(h, id);
    expect(terminal.state).toBe("failed");
    expect(terminal.note).toContain("schema drift preflight failed");

    const calls = gateCalls(h);
    // 不启动桥接、不重启正式服务、不切换 current
    expect(indexOfPrefix(calls, "systemd-run:")).toBe(-1);
    expect(indexOfPrefix(calls, `systemctl:restart ${SERVICE}`)).toBe(-1);
    expect(currentBasename(h)).toBe("rel-old");
  });

  t("发布包无检查器（滚动兼容旧发布形态）：跳过预检，照常桥接", async () => {
    const h = makeHarness();
    const id = "rel-drift-absent";
    stageRelease(h, id, { target: "explicit", filtered: true, driftChecker: false });
    expect(launch(h, id, { extraEnv: BRIDGE }).exitCode).toBe(0);
    expect((await waitTerminal(h, id)).state).toBe("healthy");
    // 无任何 schema-drift-cli 调用
    expect(gateCalls(h).filter((c) => c.includes("schema-drift-cli.ts"))).toEqual([]);
  });
});
