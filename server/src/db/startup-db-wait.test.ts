import { describe, expect, test } from "bun:test";
import {
  classifyStartupProbeFailure,
  startupDbWaitDelayMs,
  waitForStartupDb,
} from "./startup-db-wait";
import { NativeQuotaStartupGateError } from "./native-quota/startup-gate";

function gateError(
  stage: "capability" | "readiness" | "root_info",
  code: "request_failed" | "invalid_info" | "invalid_document" | "contract_version_mismatch",
  diagnostics: string[] = [],
): NativeQuotaStartupGateError {
  return new NativeQuotaStartupGateError(stage, code as never, diagnostics);
}

function noSleep(): (ms: number) => Promise<void> {
  return () => Promise.resolve();
}

function silentLog(): () => void {
  return () => undefined;
}

describe("startupDbWaitDelayMs", () => {
  test("1s 起步、指数增长、封顶 15s", () => {
    const fixed = () => 0.5; // jitter 中立
    expect(startupDbWaitDelayMs(1, fixed)).toBe(1000);
    expect(startupDbWaitDelayMs(2, fixed)).toBe(2000);
    expect(startupDbWaitDelayMs(3, fixed)).toBe(4000);
    expect(startupDbWaitDelayMs(4, fixed)).toBe(8000);
    expect(startupDbWaitDelayMs(5, fixed)).toBe(15000);
    expect(startupDbWaitDelayMs(6, fixed)).toBe(15000);
    expect(startupDbWaitDelayMs(100, fixed)).toBe(15000);
  });

  test("jitter 保持在 ±20% 内", () => {
    for (let i = 0; i < 200; i += 1) {
      const delay = startupDbWaitDelayMs(1);
      expect(delay).toBeGreaterThanOrEqual(800);
      expect(delay).toBeLessThanOrEqual(1200);
    }
  });
});

describe("classifyStartupProbeFailure", () => {
  test("网络层失败（fetch 抛出）→ unreachable", () => {
    const err = gateError("capability", "request_failed", ["http://127.0.0.1:8000/capabilities"]);
    expect(classifyStartupProbeFailure(err)).toBe("unreachable");
  });

  test("readiness 非 200（db warmup）→ unreachable", () => {
    const err = gateError("readiness", "request_failed", ["http://x/ready returned HTTP 503"]);
    expect(classifyStartupProbeFailure(err)).toBe("unreachable");
  });

  test("capability 5xx → unreachable（warmup 抖动）", () => {
    const err = gateError("capability", "request_failed", ["http://x/capabilities returned HTTP 500"]);
    expect(classifyStartupProbeFailure(err)).toBe("unreachable");
  });

  test("capability 404 → incompatible（二进制没有该端点）", () => {
    const err = gateError("capability", "request_failed", ["http://x/capabilities returned HTTP 404"]);
    expect(classifyStartupProbeFailure(err)).toBe("incompatible");
  });

  test("契约校验失败 → incompatible", () => {
    const err = gateError("capability", "contract_version_mismatch", ["expected v2 got v1"]);
    expect(classifyStartupProbeFailure(err)).toBe("incompatible");
  });

  test("invalid_info → incompatible（配合连接存活判定）", () => {
    const err = gateError("root_info", "invalid_info", ["ledger.state=initializing"]);
    expect(classifyStartupProbeFailure(err)).toBe("incompatible");
  });

  test("非 JSON 响应 → unreachable（不构成不兼容证据）", () => {
    const err = gateError("capability", "invalid_document", ["not json"]);
    expect(classifyStartupProbeFailure(err)).toBe("unreachable");
  });

  test("非 gate 错误 → incompatible（未知错误不退避）", () => {
    expect(classifyStartupProbeFailure(new Error("socket hangup"))).toBe("incompatible");
  });
});

describe("waitForStartupDb", () => {
  function deps(overrides: Partial<Parameters<typeof waitForStartupDb>[0]> = {}) {
    return {
      probe: async () => undefined,
      initRoot: async () => undefined,
      checkRoot: async () => true,
      verify: async () => undefined,
      sleep: noSleep(),
      log: silentLog() as never,
      ...overrides,
    };
  }

  test("一次通过：零退避直接就绪", async () => {
    let probeCalls = 0;
    await waitForStartupDb(deps({ probe: async () => { probeCalls += 1; } }));
    expect(probeCalls).toBe(1);
  });

  test("不可达失败按序退避后自愈", async () => {
    let attempts = 0;
    const delays: number[] = [];
    await waitForStartupDb(deps({
      probe: async () => {
        attempts += 1;
        if (attempts < 4) {
          throw gateError("capability", "request_failed", ["connection refused"]);
        }
      },
      log: ((line: { delayMs: number }) => { delays.push(line.delayMs); }) as never,
    }));
    expect(attempts).toBe(4);
    expect(delays.length).toBe(3);
    // jitter 下只断言单调区间不归并精确值
    expect(delays[0]).toBeGreaterThanOrEqual(800);
    expect(delays[0]).toBeLessThanOrEqual(1200);
    expect(delays[2]).toBeGreaterThanOrEqual(3200);
    expect(delays[2]).toBeLessThanOrEqual(4800);
  });

  test("不兼容失败立即抛出、不重试", async () => {
    let attempts = 0;
    let threw: unknown;
    try {
      await waitForStartupDb(deps({
        probe: async () => {
          attempts += 1;
          throw gateError("capability", "contract_version_mismatch" as never, ["wrong"]);
        },
      }));
    } catch (cause) {
      threw = cause;
    }
    expect(attempts).toBe(1);
    expect(threw).toBeInstanceOf(NativeQuotaStartupGateError);
  });

  test("探测通过但根连接不可达 → 按 unreachable 退避", async () => {
    let attempts = 0;
    const delays: number[] = [];
    await waitForStartupDb(deps({
      checkRoot: async () => {
        attempts += 1;
        return attempts >= 3;
      },
      log: ((line: { delayMs: number }) => { delays.push(line.delayMs); }) as never,
    }));
    expect(delays.length).toBeGreaterThanOrEqual(1);
  });

  test("verify 失败且连接存活 → incompatible 硬失败", async () => {
    let threw: unknown;
    let verifyCalls = 0;
    try {
      await waitForStartupDb(deps({
        verify: async () => {
          verifyCalls += 1;
          throw gateError("root_info", "invalid_info", ["format_version=0"]);
        },
        checkRoot: async () => true,
      }));
    } catch (cause) {
      threw = cause;
    }
    expect(threw).toBeInstanceOf(NativeQuotaStartupGateError);
    expect(verifyCalls).toBe(1);
  });

  test("verify 失败且连接同步死亡 → unreachable 退避后自愈", async () => {
    let verifyCalls = 0;
    let rootChecks = 0;
    await waitForStartupDb(deps({
      verify: async () => {
        verifyCalls += 1;
        if (verifyCalls === 1) throw gateError("root_info", "invalid_info", ["transient"]);
      },
      checkRoot: async () => {
        rootChecks += 1;
        // 首轮：init 后活着（进入 verify），verify 失败后复查已死（unreachable）；
        // 之后全部存活，第二轮 verify 通过。
        return rootChecks !== 2;
      },
    }));
    expect(verifyCalls).toBe(2);
  });

  test("退避无总时长上限（多次失败仍继续）", async () => {
    let attempts = 0;
    await waitForStartupDb(deps({
      probe: async () => {
        attempts += 1;
        if (attempts < 25) throw gateError("capability", "request_failed", ["connection refused"]);
      },
    }));
    expect(attempts).toBe(25);
  });
});

describe("beforeFirstRetry 钩子", () => {
  test("首轮即就绪：钩子不触发", async () => {
    let fired = 0;
    await waitForStartupDb({
      probe: async () => {},
      initRoot: async () => {},
      checkRoot: async () => true,
      verify: async () => {},
      beforeFirstRetry: () => { fired += 1; },
    });
    expect(fired).toBe(0);
  });

  test("首轮不可达后自愈：钩子恰好触发一次且在首个退避日志之前", async () => {
    const events: string[] = [];
    let probes = 0;
    await waitForStartupDb({
      probe: async () => {
        probes += 1;
        if (probes < 3) {
          throw new NativeQuotaStartupGateError("capability", "request_failed", ["fetch failed"]);
        }
      },
      initRoot: async () => {},
      checkRoot: async () => true,
      verify: async () => {},
      sleep: async () => {},
      random: () => 0.5,
      log: () => events.push("log"),
      beforeFirstRetry: () => events.push("hook"),
    });
    expect(events).toEqual(["hook", "log", "log"]);
  });

  test("首轮不兼容硬失败：钩子不触发", async () => {
    let fired = 0;
    await expect(
      waitForStartupDb({
        probe: async () => {
          throw new NativeQuotaStartupGateError("capability", "unsupported_capability_major", ["major=99"]);
        },
        initRoot: async () => {},
        checkRoot: async () => true,
        verify: async () => {},
        beforeFirstRetry: () => { fired += 1; },
      }),
    ).rejects.toBeInstanceOf(NativeQuotaStartupGateError);
    expect(fired).toBe(0);
  });
});
