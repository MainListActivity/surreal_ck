import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BEFORE,
  HOOK_OK,
  SERVICE,
  SHA,
  TEST_TIMEOUT_MS,
  cleanupHarnesses,
  countPrefix,
  currentBasename,
  gateCalls,
  launch,
  makeHarness,
  readText,
  run,
  serviceState,
  stageRelease,
  waitTerminal,
  waitUntil,
  writeStateFile,
} from "./origin-release-harness";

/** 零停机桥接：重启正式 unit 前在旁路端口拉起新发布，正式进程健康后再停桥接。 */

const BRIDGE = { ORIGIN_BRIDGE: "1", ORIGIN_BRIDGE_SETTLE_SEC: "0" };
const CHECK_NOT_NEEDED = "#!/usr/bin/env bash\necho \"check:ran\" >>\"$GATE_LOG\"\necho \"pre-start: not-needed\"\n";
const CHECK_NEEDED = "#!/usr/bin/env bash\necho \"check:ran\" >>\"$GATE_LOG\"\necho \"pre-start: needed\"\n";
const t = (name: string, fn: () => Promise<void>) => test(name, fn, TEST_TIMEOUT_MS);

afterEach(cleanupHarnesses);

function indexOfPrefix(calls: string[], prefix: string): number {
  return calls.findIndex((c) => c.startsWith(prefix));
}

function lastIndexOfPrefix(calls: string[], prefix: string): number {
  return calls.findLastIndex((c) => c.startsWith(prefix));
}

describe("origin-release 零停机桥接", () => {
  t("无发布钩子：桥接健康 → 重启正式 unit（不先 stop）→ 正式健康后停桥接", async () => {
    const h = makeHarness();
    const id = "rel-bridge-ok";
    stageRelease(h, id, { target: "explicit", filtered: true });
    expect(launch(h, id, { extraEnv: BRIDGE }).exitCode).toBe(0);
    expect((await waitTerminal(h, id)).state).toBe("healthy");
    expect(currentBasename(h)).toBe(id);

    const calls = gateCalls(h);
    const run = indexOfPrefix(calls, "systemd-run:");
    expect(run).toBeGreaterThan(-1);
    const runCall = calls[run] ?? "";
    expect(runCall).toContain(`--unit=${SERVICE}-bridge`);
    expect(runCall).toContain("--setenv=PORT=8081");
    expect(runCall).toContain("--setenv=SERVER_BACKGROUND_WORKERS=off");
    expect(runCall).toContain(`releases/${id}/server/src/index.ts`);
    expect(indexOfPrefix(calls, "curl-bridge:")).toBeGreaterThan(run);
    const restart = indexOfPrefix(calls, `systemctl:restart ${SERVICE}`);
    expect(restart).toBeGreaterThan(indexOfPrefix(calls, "curl-bridge:"));
    expect(calls).not.toContain(`systemctl:stop ${SERVICE}`);
    expect(lastIndexOfPrefix(calls, `systemctl:stop ${SERVICE}-bridge`)).toBeGreaterThan(restart);
    expect(serviceState(h)).toBe("active");
    expect(existsSync(join(h.stateDir, "bridge.active"))).toBe(false);
  });

  t("同一 release 的 PID 在桥接收尾前易主：保留锁与桥接恢复标记，不碰接手者的现场", async () => {
    const h = makeHarness();
    const id = "rel-bridge-lost-owner";
    stageRelease(h, id, { target: "explicit", filtered: true });
    // Intercept only the final bridge-settle wait on this private host.
    appendFileSync(h.prelude, `
eval "$(declare -f sleep | sed '1s/sleep/original_sleep/')"
sleep() {
  if [ "$1" = "17" ]; then
    echo 2147483647 > "$ORIGIN_ROOT/deploy-state/lock/pid"
    printf successor > "$ORIGIN_ENV_FILE"
    return 0
  fi
  original_sleep "$@"
}
`);
    expect(launch(h, id, { extraEnv: { ...BRIDGE, ORIGIN_BRIDGE_SETTLE_SEC: "17" } }).exitCode).toBe(0);
    await waitUntil(() => readText(join(h.stateDir, id + ".log")).includes("ownership lost"), "old worker fenced");
    expect(readText(join(h.lockDir, "release")).trim()).toBe(id);
    expect(readText(join(h.lockDir, "pid")).trim()).toBe("2147483647");
    expect(existsSync(join(h.stateDir, "bridge.active"))).toBe(true);
    expect(readText(h.envFile)).toBe("successor");
    expect(currentBasename(h)).toBe(id);
    // Only the clean-start stop, before any bridge process is launched.
    expect(countPrefix(gateCalls(h), `systemctl:stop ${SERVICE}-bridge`)).toBe(1);
  });

  t("预检确认内容迁移无需冻结 → 跳过停服与钩子，走桥接", async () => {
    const h = makeHarness();
    const id = "rel-bridge-check";
    stageRelease(h, id, { target: "explicit", filtered: true, hookBody: HOOK_OK, checkBody: CHECK_NOT_NEEDED });
    expect(launch(h, id, { extraEnv: BRIDGE }).exitCode).toBe(0);
    expect((await waitTerminal(h, id)).state).toBe("healthy");
    const calls = gateCalls(h);
    expect(calls).toContain("check:ran");
    expect(calls).not.toContain("hook:ran");
    expect(calls).not.toContain(`systemctl:stop ${SERVICE}`);
    expect(countPrefix(calls, "systemd-run:")).toBe(1);
  });

  t("钩子需要冻结写入（预检缺失或报告 needed）→ 不桥接，沿用停服执行钩子", async () => {
    for (const [id, checkBody] of [["rel-bridge-nocheck", undefined], ["rel-bridge-needed", CHECK_NEEDED]] as const) {
      const h = makeHarness();
      stageRelease(h, id, { target: "explicit", filtered: true, hookBody: HOOK_OK, ...(checkBody ? { checkBody } : {}) });
      expect(launch(h, id, { extraEnv: BRIDGE }).exitCode).toBe(0);
      expect((await waitTerminal(h, id)).state).toBe("healthy");
      const calls = gateCalls(h);
      expect(calls).toContain("hook:ran");
      expect(indexOfPrefix(calls, `systemctl:stop ${SERVICE}`)).toBeLessThan(calls.indexOf("hook:ran"));
      expect(countPrefix(calls, "systemd-run:")).toBe(0);
    }
  });

  t("桥接健康失败 → 中止前向发布：旧进程不被停/重启，current 不变，桥接被清理", async () => {
    const h = makeHarness();
    const id = "rel-bridge-bad";
    stageRelease(h, id, { target: "explicit", filtered: true });
    expect(launch(h, id, { extraEnv: { ...BRIDGE, T_HEALTH_BAD_BRIDGE: "1", ORIGIN_BRIDGE_HEALTH_TIMEOUT_SEC: "5" } }).exitCode).toBe(0);
    const s = await waitTerminal(h, id);
    expect(s.state).not.toBe("healthy");
    expect(currentBasename(h)).toBe("rel-old");
    const calls = gateCalls(h);
    expect(countPrefix(calls, `systemctl:restart ${SERVICE}`)).toBe(0);
    expect(calls).not.toContain(`systemctl:stop ${SERVICE}`);
    expect(calls).toContain(`systemctl:stop ${SERVICE}-bridge`);
    expect(serviceState(h)).toBe("active");
    expect(existsSync(join(h.stateDir, "bridge.active"))).toBe(false);
    // 健康失败必须先把桥接输出（状态目录下的 bridge.log）写进发布日志，再清理桥接：
    // 没有这些日志 CI 无法分辨迁移失败与启动崩溃。
    const logOut = run(h, ["--log", id]).stdout;
    expect(logOut).toContain(`begin ${SERVICE}-bridge diagnostics`);
    expect(logOut).toContain("bridge: log fake bridge log line");
    expect(logOut).toContain("bridge: log [server] boot step");
    expect(logOut).toContain(`end ${SERVICE}-bridge diagnostics`);
    const diagLine = logOut.split("\n").findIndex((line) => line.includes(`begin ${SERVICE}-bridge diagnostics`));
    const stopLine = logOut.split("\n").findIndex((line) => line.includes(`bridge: stopping ${SERVICE}-bridge`));
    expect(diagLine).toBeGreaterThan(-1);
    expect(stopLine).toBeGreaterThan(diagLine);
    // systemd-run 必须把 stdout/stderr 重定向到状态目录，而不是依赖 journald。
    const runCall = calls.find((c) => c.startsWith("systemd-run:")) ?? "";
    expect(runCall).toContain("StandardOutput=append:");
    expect(runCall).toContain("StandardError=append:");
    expect(runCall).toContain("bridge.log");
  });

  t("没有确认替代监听者不能重启：同端口或旁路 unit 创建失败均原样保留旧版", async () => {
    for (const runtimeRelease of [true, false]) {
      const h = makeHarness();
      const id = runtimeRelease ? "rel-norun-sameport" : "rel-norun-sideport";
      const staged = stageRelease(h, id, { runtimeRelease });
      expect(launch(h, id, { extraEnv: { ...BRIDGE, T_BRIDGE_RUN_FAIL: "1" } }).exitCode).toBe(0);
      const terminal = await waitTerminal(h, id);
      expect(terminal.state).toBe("failed");
      expect(terminal.note).toContain("bridge launch failed");
      expect(readText(join(h.stateDir, `${id}.state`))).toContain("alert_note=release_failed\n");
      expect(currentBasename(h)).toBe("rel-old");
      expect(serviceState(h)).toBe("active");
      expect(readText(h.envFile)).toBe(BEFORE);
      expect(existsSync(staged.envPath)).toBe(false);
      expect(existsSync(join(h.stateDir, "bridge.active"))).toBe(false);
      const calls = gateCalls(h);
      expect(countPrefix(calls, "systemd-run:")).toBe(1);
      expect(calls).not.toContain(`systemctl:stop ${SERVICE}`);
      expect(calls).not.toContain(`systemctl:restart ${SERVICE}`);
    }
  });

  t("已有回滚目标、正式 unit 原已停：恢复服务不依赖启动桥接", async () => {
    const h = makeHarness();
    const id = "rel-main-inactive";
    stageRelease(h, id, { runtimeRelease: true });
    expect(launch(h, id, { extraEnv: { ...BRIDGE, T_ACTIVE: "inactive", T_BRIDGE_RUN_FAIL: "1" } }).exitCode).toBe(0);
    expect((await waitTerminal(h, id)).state).toBe("healthy");
    expect(currentBasename(h)).toBe(id);
    const calls = gateCalls(h);
    expect(countPrefix(calls, "systemd-run:")).toBe(0);
    expect(countPrefix(calls, `systemctl:restart ${SERVICE}`)).toBe(1);
  });

  t("生产终态调用公司告警；发送失败不改变发布结果", async () => {
    for (const [runId, state, note, extraEnv] of [
      ["125", "failed", "release_failed", { T_BRIDGE_RUN_FAIL: "1" }],
      ["123", "failed", "bridge_health_failed", { T_HEALTH_BAD_BRIDGE: "1", ORIGIN_BRIDGE_HEALTH_TIMEOUT_SEC: "5" }],
      ["124", "rolled-back", "previous_restored", { T_HEALTH_BAD_RELEASE: `${SHA.slice(0, 7)}-ci124` }],
    ] as const) {
      const h = makeHarness();
      const id = `${SHA.slice(0, 7)}-ci${runId}`;
      const helper = join(h.dir, "sck-ops-alert");
      writeFileSync(helper, '#!/bin/bash\nprintf "alert:%s\\n" "$*" >>"$GATE_LOG"\nexit 1\n', { mode: 0o700 });
      const staged = stageRelease(h, id, { target: "explicit", filtered: true });
      expect(launch(h, id, {
        approval: `deploy-production-${runId}`,
        extraEnv: { ...BRIDGE, ...extraEnv, ORIGIN_OPS_ALERT_BIN: helper },
      }).exitCode).toBe(0);
      const terminal = await waitTerminal(h, id);
      expect(terminal.state).toBe(state);
      expect(currentBasename(h)).toBe("rel-old");
      expect(existsSync(staged.envPath)).toBe(false);
      expect(gateCalls(h).filter((line) => line.startsWith("alert:"))).toEqual([
        `alert:--company-only --env-file ${h.envFile} --deploy-state-dir ${h.stateDir} --release ${runId} ${SHA}`,
      ]);
      expect(readText(join(h.stateDir, `${id}.state`))).toContain(`alert_note=${note}\n`);
      expect(readText(join(h.stateDir, `${id}.log`))).toContain("production release ops alert could not be sent");
    }
  });

  // 会议闸第二查：第一查放行后到切换前的窗口内新开会议 → 拒绝激活。
  // 闸桩按调用次数作答：第一次（停服前检查）无会，其后（切换前临界点）两人。
  const GATE_FLIP = `#!/usr/bin/env bash
f="$GATE_LOG.meeting-count"
n=$(cat "$f" 2>/dev/null || echo 0)
echo $((n + 1)) > "$f"
if [ "$n" -eq 0 ]; then printf 'active_rooms=0\n'; else printf 'active_rooms=2\n'; fi
`;

  t("bridge 准备期间开会 → 第二查拒绝激活：桥接收干净、旧服务在、current 不变、env 恢复", async () => {
    const h = makeHarness();
    const id = "rel-bridge-gate-flip";
    stageRelease(h, id, { target: "explicit", filtered: true, gateBody: GATE_FLIP });
    expect(launch(h, id, { extraEnv: BRIDGE }).exitCode).toBe(0);
    const s = await waitTerminal(h, id);
    expect(s.state).toBe("failed");
    expect(s.note).toContain("meeting");
    expect(s.note).toContain("pre-switch");
    expect(currentBasename(h)).toBe("rel-old");

    const calls = gateCalls(h);
    // 正式服务全程未被触碰：没有 restart，更没有 stop。
    expect(countPrefix(calls, `systemctl:restart ${SERVICE}`)).toBe(0);
    expect(calls).not.toContain(`systemctl:stop ${SERVICE}`);
    // 桥接已拉起且被收干净。
    expect(countPrefix(calls, "systemd-run:")).toBe(1);
    expect(countPrefix(calls, `systemctl:stop ${SERVICE}-bridge`)).toBeGreaterThan(0);
    expect(existsSync(join(h.stateDir, "bridge.active"))).toBe(false);
    // 旧服务仍是活跃态（unit 状态文件从未被写成 inactive）。
    expect(serviceState(h)).toBe("active");
    // env 增改已恢复。
    expect(readText(h.envFile)).toBe(BEFORE);
  });

  t("闸计数一致（两次都无会）→ 桥接正常完成激活", async () => {
    const h = makeHarness();
    const id = "rel-bridge-gate-clear";
    stageRelease(h, id, { target: "explicit", filtered: true });
    expect(launch(h, id, { extraEnv: BRIDGE }).exitCode).toBe(0);
    expect((await waitTerminal(h, id)).state).toBe("healthy");
    expect(currentBasename(h)).toBe(id);
    expect(countPrefix(gateCalls(h), `systemctl:restart ${SERVICE}`)).toBe(1);
  });
});

describe("origin-release 同端口交接（SO_REUSEPORT）", () => {
  // 对每个目标进程各模拟一次 DB 503、一次旧版 200/down，第三次才就绪。
  const transient = `
eval "$(declare -f curl | sed '1s/curl/original_curl/')"
curl() {
  local target marker n
  target=$(basename "$(readlink "$ORIGIN_ROOT/current")")
  marker="$GATE_LOG.$target.$(cat "$GATE_LOG.serving" 2>/dev/null || echo single)"
  n=$(cat "$marker" 2>/dev/null || echo 0)
  echo $((n + 1)) >"$marker"
  echo "sample:$target:$n" >>"$GATE_LOG"
  if [ "$n" = 0 ]; then return 22; fi
  if [ "$n" = 1 ]; then
    echo '{"status":"degraded","surrealdb":"down","last":{"status":"ok","surrealdb":"up"}}'
    return 0
  fi
  original_curl "$@"
}
`;

  t("桥接、正式进程分别等 DB 恢复，不因一次 503 回滚", async () => {
    const h = makeHarness();
    const id = "rel-rolling-db";
    appendFileSync(h.prelude, transient);
    stageRelease(h, id, { runtimeRelease: true });
    expect(launch(h, id, { extraEnv: BRIDGE }).exitCode).toBe(0);
    expect((await waitTerminal(h, id)).state).toBe("healthy");
    const calls = gateCalls(h);
    expect(countPrefix(calls, "sample:rel-old:")).toBe(3);
    expect(countPrefix(calls, "sample:" + id + ":")).toBe(3);
    expect(countPrefix(calls, "systemctl:restart")).toBe(1);
  });

  for (const situation of ["exclusive", "shared", "bridge-only", "wrong-sha"] as const) {
    t("verified 后中断，恢复须容忍短抖但不能让桥接代答：" + situation, async () => {
      const h = makeHarness();
      const id = "rel-verified";
      stageRelease(h, id, { runtimeRelease: true });
      expect(launch(h, id).exitCode).toBe(0);
      expect((await waitTerminal(h, id)).state).toBe("healthy");
      // 保留刚才激活的 current，构造 verified 已落盘、尚未 settle 的中断现场。
      writeStateFile(h, id, { phase: "verified", switched: "1", svc_touched: "1" });
      if (situation !== "exclusive") writeFileSync(join(h.stateDir, "bridge.active"), SHA + "\n");
      if (situation === "bridge-only") writeFileSync(h.gateLog + ".serving", "bridge\n");
      appendFileSync(h.prelude, transient);
      const options = {
        ORIGIN_BRIDGE_HEALTH_TIMEOUT_SEC: "10",
        T_CURL_SHA: situation === "wrong-sha" ? "f".repeat(40) : SHA,
      };
      expect(run(h, ["--recover", id], options).exitCode).toBe(0);
      const ok = situation === "exclusive" || situation === "shared";
      expect((await waitTerminal(h, id)).state).toBe(ok ? "healthy" : "rolled-back");
      expect(currentBasename(h)).toBe(ok ? id : "rel-old");
      const calls = gateCalls(h);
      expect(countPrefix(calls, "sample:" + id + ":")).toBeGreaterThanOrEqual(3);
      expect(countPrefix(calls, "systemctl:restart")).toBe(ok ? 1 : 2);
      // 回滚目标短抖同样应等恢复；一直 down 不能记 healthy。
      if (!ok) expect(countPrefix(calls, "sample:rel-old:")).toBe(3);
      expect(existsSync(join(h.stateDir, "bridge.active"))).toBe(false);
    });
  }

  t("sha 载体齐备：同端口桥接（PORT=主端口、无 HOST 覆盖）→ 身份确认 → 重启 → 身份化健康 → 停桥接", async () => {
    const h = makeHarness();
    const id = "rel-sameport-ok";
    stageRelease(h, id, { target: "explicit", filtered: true, runtimeRelease: true });
    expect(launch(h, id, { extraEnv: BRIDGE }).exitCode).toBe(0);
    expect((await waitTerminal(h, id)).state).toBe("healthy");

    const calls = gateCalls(h);
    const runIdx = indexOfPrefix(calls, "systemd-run:");
    expect(runIdx).toBeGreaterThan(-1);
    const runCall = calls[runIdx] ?? "";
    // 同端口：绑主端口 8080（health_url 提取），绝不覆盖 HOST（须与正式 unit 同地址入组）。
    expect(runCall).toContain("--setenv=PORT=8080");
    expect(runCall).not.toContain("--setenv=HOST");
    expect(runCall).toContain("--setenv=SERVER_BACKGROUND_WORKERS=off");
    // 旁路 8081 全程未被使用。
    expect(calls.some((c) => c.startsWith("curl-bridge:"))).toBe(false);
    expect(calls.filter((c) => c.startsWith("systemd-run:")).length).toBe(1);
    // 正式重启与桥接收尾次序不变。
    const restart = indexOfPrefix(calls, `systemctl:restart ${SERVICE}`);
    expect(restart).toBeGreaterThan(runIdx);
    expect(lastIndexOfPrefix(calls, `systemctl:stop ${SERVICE}-bridge`)).toBeGreaterThan(restart);
    expect(serviceState(h)).toBe("active");
  });

  t("同端口 unit 即死（旧二进制无 reusePort 占端口）：自动回退 8081 旁路完成激活", async () => {
    const h = makeHarness();
    const id = "rel-sameport-fallback";
    stageRelease(h, id, { target: "explicit", filtered: true, runtimeRelease: true });
    expect(launch(h, id, { extraEnv: { ...BRIDGE, T_BRIDGE_DEAD: "1" } }).exitCode).toBe(0);
    expect((await waitTerminal(h, id)).state).toBe("healthy");

    const calls = gateCalls(h);
    const runs = calls.filter((c) => c.startsWith("systemd-run:"));
    // 先尝同端口 8080，unit 死亡后回退旁路 8081，两次拉起按序。
    expect(runs.length).toBe(2);
    expect(runs[0]).toContain("--setenv=PORT=8080");
    expect(runs[1]).toContain("--setenv=PORT=8081");
    expect(indexOfPrefix(calls, "curl-bridge:")).toBeGreaterThan(-1);
  });

  t("无 sha 载体（旧发布形态）：直接旁路，不尝试同端口", async () => {
    const h = makeHarness();
    const id = "rel-no-sha";
    stageRelease(h, id, { target: "explicit", filtered: true });
    expect(launch(h, id, { extraEnv: BRIDGE }).exitCode).toBe(0);
    expect((await waitTerminal(h, id)).state).toBe("healthy");

    const runs = gateCalls(h).filter((c) => c.startsWith("systemd-run:"));
    expect(runs.length).toBe(1);
    expect(runs[0]).toContain("--setenv=PORT=8081");
  });
});
