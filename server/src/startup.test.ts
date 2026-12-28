import { Agent, request as httpRequest } from "node:http";
import { closeConnectionAfterResponse } from "./http-shutdown";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { startServer } from "./startup";
import { createApp } from "./app";
import { RosterMeetingService } from "./meeting/roster";
import { startupPhase } from "./startup-state";
import { QueryError } from "surrealdb";
import { NativeQuotaStartupGateError } from "./db/native-quota/startup-gate";

describe("server startup", () => {
  // 失败路径把模块级 startupPhase 留在非 ready 态——同 shard 的 health 等
  // 测试会读到 503 门。每个用例后复位，避免跨文件污染。
  afterEach(() => {
    startupPhase.current = "ready";
  });

  test("ensures the system schema before the traffic gate opens", async () => {
    const calls: string[] = [];

    await startServer({
      host: "127.0.0.1",
      port: 18080,
      envName: "test",
      probeNativeQuotaHttp: async () => {
        calls.push("quota-http");
      },
      initRootConnection: async () => {
        calls.push("init-root");
      },
      verifyNativeQuotaRootHandshake: async () => {
        calls.push("quota-root-info");
      },
      ensureSystemSchema: async () => {
        calls.push("ensure-system-schema");
      },
      seedSystemAdmins: async () => {
        calls.push("seed-admins");
      },
      seedQuotaPlans: async () => {
        calls.push("seed-plans");
      },
      migrateAllWorkspaces: async () => {
        calls.push("migrate-workspaces");
        return { total: 0, migrated: [], held: [] };
      },
      createApp: () => {
        calls.push("create-app");
        return { fetch: () => new Response("ok") };
      },
      serve: () => {
        calls.push("listen");
        return { stop: () => calls.push("stop") };
      },
      closeRootConnection: async () => {
        calls.push("close-root");
      },
    });

    // 首轮 db 就绪的正常路径：监听点保持原时序——boot 全部完成后才绑定端口，
    // 「schema 先于流量」由监听时序承载，发布激活的被动回退语义零变化。
    expect(calls).toEqual([
      "create-app",
      "quota-http",
      "init-root",
      "quota-root-info",
      "ensure-system-schema",
      "seed-admins",
      "seed-plans",
      "migrate-workspaces",
      "listen",
    ]);
  });

  test("starts the reconcile heartbeat after the server is listening", async () => {
    const calls: string[] = [];

    const running = await startServer({
      host: "127.0.0.1",
      port: 18080,
      envName: "test",
      probeNativeQuotaHttp: async () => {
        calls.push("quota-http");
      },
      initRootConnection: async () => {
        calls.push("init-root");
      },
      verifyNativeQuotaRootHandshake: async () => {
        calls.push("quota-root-info");
      },
      ensureSystemSchema: async () => {
        calls.push("ensure-system-schema");
      },
      seedSystemAdmins: async () => {
        calls.push("seed-admins");
      },
      seedQuotaPlans: async () => {
        calls.push("seed-plans");
      },
      migrateAllWorkspaces: async () => {
        calls.push("migrate-workspaces");
        return { total: 0, migrated: [], held: [] };
      },
      createApp: () => {
        calls.push("create-app");
        return { fetch: () => new Response("ok") };
      },
      serve: () => {
        calls.push("listen");
        return { stop: () => calls.push("stop") };
      },
      startReconcileLoop: () => {
        calls.push("reconcile-loop");
        return { stop: () => calls.push("reconcile-stop") };
      },
      startPaddleReconciliation: () => {
        calls.push("paddle-reconciliation");
        return { stop: () => calls.push("paddle-stop") };
      },
      startPaddleBillingCountry: () => {
        calls.push("paddle-billing-country");
        return { wake() {}, stop: () => calls.push("paddle-country-stop") };
      },
      closeRootConnection: async () => {
        calls.push("close-root");
      },
    });

    // reconcile loop 在开闸之后启动，不阻塞 boot
    expect(calls).toEqual([
      "create-app",
      "quota-http",
      "init-root",
      "quota-root-info",
      "ensure-system-schema",
      "seed-admins",
      "seed-plans",
      "migrate-workspaces",
      "listen",
      "paddle-reconciliation",
      "paddle-billing-country",
      "reconcile-loop",
    ]);

    // shutdown 应停掉心跳并关闭 root
    await running.shutdown("SIGTERM");
    expect(calls).toEqual([
      "create-app",
      "quota-http",
      "init-root",
      "quota-root-info",
      "ensure-system-schema",
      "seed-admins",
      "seed-plans",
      "migrate-workspaces",
      "listen",
      "paddle-reconciliation",
      "paddle-billing-country",
      "reconcile-loop",
      "stop",
      "reconcile-stop",
      "paddle-stop",
      "paddle-country-stop",
      "close-root",
    ]);
  });

  test("监听后启动员工 reconcile，关停时等待执行窗口收尾", async () => {
    const calls: string[] = [];
    const running = await startServer({
      host: "127.0.0.1",
      port: 18080,
      envName: "test",
      probeNativeQuotaHttp: async () => {},
      initRootConnection: async () => {},
      verifyNativeQuotaRootHandshake: async () => {},
      ensureSystemSchema: async () => {},
      seedSystemAdmins: async () => {},
      seedQuotaPlans: async () => {},
      migrateAllWorkspaces: async () => ({ total: 0, migrated: [], held: [] }),
      createApp: () => ({ fetch: () => new Response("ok") }),
      serve: () => ({ stop: () => calls.push("server:stop") }),
      startReconcileLoop: () => ({ stop: () => {} }),
      startEmployeeReconciler: () => {
        calls.push("employee-reconcile:start");
        return { async stop() { calls.push("employee-reconcile:stop"); } };
      },
      closeRootConnection: async () => { calls.push("root:close"); },
    });

    await running.shutdown("SIGTERM");

    expect(calls).toEqual([
      "employee-reconcile:start",
      "server:stop",
      "employee-reconcile:stop",
      "root:close",
    ]);
  });

  test("开闸前启动原生配额 runtime，并在 root 连接关闭前停止", async () => {
    const calls: string[] = [];
    const running = await startServer({
      host: "127.0.0.1",
      port: 18080,
      envName: "test",
      probeNativeQuotaHttp: async () => {},
      initRootConnection: async () => {},
      verifyNativeQuotaRootHandshake: async () => {},
      ensureSystemSchema: async () => {},
      seedSystemAdmins: async () => {},
      seedQuotaPlans: async () => {},
      migrateAllWorkspaces: async () => ({ total: 0, migrated: [], held: [] }),
      createApp: () => ({ fetch: () => new Response("ok") }),
      serve: () => {
        calls.push("server:start");
        return { stop: () => calls.push("server:stop") };
      },
      startReconcileLoop: () => ({ stop: () => {} }),
      startQuotaRuntime: () => {
        calls.push("quota:start");
        return { stop() {
          calls.push("quota:stop");
        } };
      },
      closeRootConnection: async () => {
        calls.push("root:close");
      },
    });

    await running.shutdown("SIGTERM");

    expect(calls).toEqual([
      "quota:start",
      "server:start",
      "server:stop",
      "quota:stop",
      "root:close",
    ]);
  });

  test("关停先停监听并等待在途请求排空，再停后台任务、关闭 root", async () => {
    const calls: string[] = [];
    let finishDrain = () => {};
    const running = await startServer({
      ...minimalDeps(),
      serve: () => ({
        stop: () => {
          calls.push("server:stop");
          return new Promise<void>((resolve) => {
            finishDrain = () => {
              calls.push("server:drained");
              resolve();
            };
          });
        },
      }),
      startQuotaRuntime: () => ({ stop: () => calls.push("quota:stop") }),
      closeRootConnection: async () => { calls.push("root:close"); },
    });

    const shutdown = running.shutdown("SIGTERM");
    await Bun.sleep(5);
    expect(calls).toEqual(["server:stop"]);
    finishDrain();
    await shutdown;

    expect(calls).toEqual(["server:stop", "server:drained", "quota:stop", "root:close"]);
  });

  test("排空超时后强制断开在途连接，再关闭 root", async () => {
    const calls: string[] = [];
    const running = await startServer({
      ...minimalDeps(),
      shutdownDrainMs: 10,
      serve: () => ({
        stop: (closeActiveConnections?: boolean) => {
          calls.push(closeActiveConnections ? "server:stop-force" : "server:stop");
          return closeActiveConnections ? Promise.resolve() : new Promise<void>(() => {});
        },
      }),
      closeRootConnection: async () => { calls.push("root:close"); },
    });

    await running.shutdown("SIGTERM");

    expect(calls).toEqual(["server:stop", "server:stop-force", "root:close"]);
  });

  test("a rejected forced HTTP stop still attempts ordered cleanup and cannot report success", async () => {
    const calls: string[] = [];
    const running = await startServer({
      ...minimalDeps(), shutdownDrainMs: 5,
      serve: () => ({ stop: (force) => force ? Promise.reject(new Error("fixture")) : new Promise<void>(() => {}) }),
      closeRootConnection: async () => { calls.push("closed"); },
    });
    await expect(running.shutdown("SIGTERM", (s) => calls.push(s))).rejects.toThrow("Forced HTTP shutdown failed");
    expect(calls.indexOf("root")).toBeGreaterThan(calls.indexOf("workers"));
    expect(calls.slice(-2)).toEqual(["closed","http-force"]);
  });

  test("a graceful HTTP stop that rejects after the drain deadline is still a shutdown failure", async () => {
    let rejectGrace: (error: Error) => void = () => {};
    const originalStop = new Promise<void>((_, reject) => { rejectGrace = reject; });
    const running = await startServer({
      ...minimalDeps(), shutdownDrainMs: 5,
      serve: () => ({ stop: (force) => force ? Promise.resolve() : originalStop }),
      closeRootConnection: async () => { rejectGrace(new Error("fixture")); },
    });
    await expect(running.shutdown("SIGTERM")).rejects.toThrow("Forced HTTP shutdown failed");
  });

  test("排空时旧 keep-alive 上的在途写只提交一次，完整应答后关闭该连接", async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let commits = 0;
    let port = 0;
    const remotePorts: number[] = [];
    const running = await startServer({
      ...minimalDeps(), backgroundWorkers: false, shutdownDrainMs: 500,
      closeRootConnection: async () => {},
      createApp: () => ({
        async fetch(request) {
          if (request.method === "POST") {
            entered.resolve();
            await release.promise;
            commits++;
            const headers = new Headers({ "content-type": "text/plain" });
            headers.append("set-cookie", "a=1; Path=/");
            headers.append("set-cookie", "b=2; Path=/");
            return new Response("ack", { status: 201, headers });
          }
          return new Response("ready");
        },
      }),
      serve(options) {
        const server = Bun.serve({
          hostname: "127.0.0.1", port: 0,
          fetch(req, listener) {
            const peer = listener.requestIP(req);
            if (peer) remotePorts.push(peer.port);
            return options.fetch(req, listener);
          },
        });
        port = server.port!;
        return server;
      },
    });
    const call = (method: "GET" | "POST") => new Promise<{
      status?: number; connection?: string; cookies?: string[]; body: string;
    }>((resolve, reject) => {
      const req = httpRequest({ hostname: "127.0.0.1", port, method, agent }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (piece: string) => { body += piece; });
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode, body, connection: res.headers.connection,
          cookies: res.headers["set-cookie"] }));
      });
      req.once("error", reject);
      req.setTimeout(2000, () => req.destroy(new Error("local test timeout")));
      req.end();
    });
    let stopped: Promise<void> | undefined;
    try {
      expect((await call("GET")).connection).not.toBe("close");
      const reply = call("POST");
      await entered.promise;
      stopped = running.shutdown("SIGTERM");
      release.resolve();
      const received = await reply;
      expect(received).toMatchObject({ status: 201, body: "ack", connection: "close", cookies: ["a=1; Path=/", "b=2; Path=/"] });
      expect(commits).toBe(1);
      expect(remotePorts).toHaveLength(2);
      expect(new Set(remotePorts).size).toBe(1);
      await stopped;
    } finally {
      release.resolve();
      agent.destroy();
      await (stopped ?? running.shutdown("SIGTERM"));
    }
  });

  test("只读响应头的重定向在排空时保留状态与目标，不重新执行处理函数", () => {
    const response = closeConnectionAfterResponse(Response.redirect("http://127.0.0.1/fixture", 307));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("http://127.0.0.1/fixture");
    expect(response.headers.get("connection")).toBe("close");
  });
  test("backgroundWorkers=false（发布桥接进程）只服务 HTTP，不启动任何后台循环", async () => {
    const calls: string[] = [];
    const running = await startServer({
      ...minimalDeps(),
      backgroundWorkers: false,
      createApp: () => ({
        fetch: () => new Response("ok"),
        startTrialJobWorker: () => {
          calls.push("trial-jobs:start");
          return { stop() {} };
        },
      }),
      serve: () => {
        calls.push("listen");
        return { stop: () => calls.push("server:stop") };
      },
      startQuotaRuntime: () => {
        calls.push("quota:start");
        return { stop() {} };
      },
      startReconcileLoop: () => {
        calls.push("reconcile:start");
        return { stop: () => {} };
      },
      startEmployeeReconciler: () => {
        calls.push("employee-reconcile:start");
        return { async stop() {} };
      },
      closeRootConnection: async () => { calls.push("root:close"); },
    });

    await running.shutdown("SIGTERM");

    expect(calls).toEqual(["listen", "server:stop", "root:close"]);
  });

  for (const scenario of ["main", "bridge", "schema-failed"] as const) {
    test(`会议恢复在 schema 就绪后、监听前启动，关库前停止：${scenario}`, async () => {
      const calls: string[] = [];
      const boot = startServer({
        ...minimalDeps(), backgroundWorkers: scenario === "main",
        ensureSystemSchema: async () => {
          if (scenario === "schema-failed") throw new Error("schema failed");
          calls.push("schema");
        },
        createApp: () => ({
          fetch: () => new Response("ok"),
          startMeetingRecovery: () => {
            calls.push("recovery:start");
            return { settled: Promise.resolve(), stop: async () => { calls.push("recovery:stop"); } };
          },
        }),
        serve: () => { calls.push("listen"); return { stop() {} }; },
        closeRootConnection: async () => { calls.push("root:close"); },
      });
      if (scenario === "schema-failed") {
        await expect(boot).rejects.toThrow("schema failed");
        expect(calls).toEqual([]);
        return;
      }
      await (await boot).shutdown("test");
      expect(calls).toEqual(["schema", "recovery:start", "listen", "recovery:stop", "root:close"]);
    });
  }

  test("会议恢复迟迟未完成时最多推迟监听约 1 秒", async () => {
    const started = performance.now();
    const running = await startServer({
      ...minimalDeps(), backgroundWorkers: false,
      createApp: () => ({
        fetch: () => new Response("ok"),
        startMeetingRecovery: () => ({ settled: new Promise<void>(() => {}), stop: async () => {} }),
      }),
      serve: () => ({ stop() {} }), closeRootConnection: async () => {},
    });
    expect(performance.now() - started).toBeLessThan(2000);
    await running.shutdown("test");
  });

  for (const scenario of ["ready", "bridge", "schema-failed"] as const) {
    test(`名册收尾巡检只由就绪的正式进程启动：${scenario}`, async () => {
      const calls: string[] = [];
      const waiting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const patrol = spyOn(RosterMeetingService.prototype, "startSettlementPatrol")
        .mockImplementation(() => {
          calls.push("patrol:start");
          return async () => { await Promise.resolve(); calls.push("patrol:drained"); };
        });
      try {
        const boot = startServer({
          ...minimalDeps(), backgroundWorkers: scenario !== "bridge",
          createApp: () => Object.assign(createApp(), { startTrialJobWorker: () => ({ stop() {} }) }),
          ensureSystemSchema: async () => {
            waiting.resolve();
            await release.promise;
            if (scenario === "schema-failed") throw new Error("schema failed");
            calls.push("schema:ready");
          },
          serve: () => ({ stop() {} }),
          closeRootConnection: async () => { calls.push("root:closed"); },
        });
        await waiting.promise;
        const beforeReady = calls.slice();
        release.resolve();
        if (scenario === "schema-failed") {
          await expect(boot).rejects.toThrow("schema failed");
          expect(calls).toEqual([]);
        } else {
          const server = await boot;
          await server.shutdown("test");
          expect(calls).toEqual(scenario === "ready"
            ? ["schema:ready", "patrol:start", "patrol:drained", "root:closed"]
            : ["schema:ready", "root:closed"]);
        }
        expect(beforeReady).toEqual([]);
      } finally { release.resolve(); patrol.mockRestore(); }
    });
  }

  test("正式进程监听后启动试用任务 worker，并在关闭数据库前停止领取任务", async () => {
    const calls: string[] = [];
    const running = await startServer({
      ...minimalDeps(),
      backgroundWorkers: true,
      createApp: () => ({
        fetch: () => new Response("ok"),
        startTrialJobWorker: () => {
          calls.push("jobs:start");
          return { stop: () => { calls.push("jobs:stop"); } };
        },
      }),
      serve: () => {
        calls.push("listen");
        return { stop: () => { calls.push("server:stop"); } };
      },
      startProvisioningConvergence: () => {
        calls.push("convergence:start");
        return { stop: () => { calls.push("convergence:stop"); } };
      },
      startInvitationConvergence: () => {
        calls.push("invite-convergence:start");
        return { stop: () => { calls.push("invite-convergence:stop"); } };
      },
      closeRootConnection: async () => { calls.push("root:close"); },
    });
    await running.shutdown("SIGTERM");
    expect(calls).toEqual(["listen", "jobs:start", "convergence:start", "invite-convergence:start", "server:stop", "jobs:stop", "convergence:stop", "invite-convergence:stop", "root:close"]);
  });

  test("启动步骤遇到可重试事务冲突时整步重试", async () => {
    let attempts = 0;
    const running = await startServer({
      ...minimalDeps(),
      seedQuotaPlans: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new QueryError({ code: -32000, message: "There was a problem with the key-value store: Transaction conflict: x. This transaction can be retried" });
        }
      },
      serve: () => ({ stop: () => {} }),
    });
    await running.shutdown("SIGTERM");
    expect(attempts).toBe(2);
  });

  test("引用解析校对在监听之后后台运行，桥接进程不运行", async () => {
    for (const backgroundWorkers of [true, false]) {
      const calls: string[] = [];
      const running = await startServer({
        ...minimalDeps(),
        backgroundWorkers,
        reconcileCitationResolutions: async () => { calls.push("citations"); },
        assertLegacyContentMigrated: async () => { calls.push("marker"); },
        verifyLegacyContentCopy: async () => { calls.push("audit"); },
        serve: () => {
          calls.push("listen");
          return { stop: () => {} };
        },
      });
      await Bun.sleep(0);
      await running.shutdown("SIGTERM");
      expect(calls).toEqual(backgroundWorkers ? ["marker", "listen", "citations", "audit"] : ["marker", "listen"]);
    }
  });

  test("原生配额 runtime 启动失败时关闭 root 并停掉已建立的监听", async () => {
    const calls: string[] = [];
    const failure = new Error("quota-runtime-failed");

    await expect(startServer({
      host: "127.0.0.1",
      port: 18080,
      envName: "test",
      probeNativeQuotaHttp: async () => {},
      initRootConnection: async () => {},
      verifyNativeQuotaRootHandshake: async () => {},
      ensureSystemSchema: async () => {},
      seedSystemAdmins: async () => {},
      seedQuotaPlans: async () => {},
      migrateAllWorkspaces: async () => ({ total: 0, migrated: [], held: [] }),
      createApp: () => {
        calls.push("create-app");
        return { fetch: () => new Response("ok") };
      },
      serve: () => {
        calls.push("server:start");
        return { stop: () => {} };
      },
      startQuotaRuntime: () => {
        calls.push("quota:start");
        throw failure;
      },
      closeRootConnection: async () => {
        calls.push("root:close");
      },
    })).rejects.toBe(failure);

    // 正常路径下监听点在 quota runtime 之后——失败时监听从未建立，无需停。
    expect(calls).toEqual(["create-app", "quota:start", "root:close"]);
  });

  test("still listens when starting the reconcile heartbeat throws", async () => {
    const calls: string[] = [];

    const running = await startServer({
      host: "127.0.0.1",
      port: 18080,
      envName: "test",
      probeNativeQuotaHttp: async () => {
        calls.push("quota-http");
      },
      initRootConnection: async () => {
        calls.push("init-root");
      },
      verifyNativeQuotaRootHandshake: async () => {
        calls.push("quota-root-info");
      },
      ensureSystemSchema: async () => {
        calls.push("ensure-system-schema");
      },
      seedSystemAdmins: async () => {
        calls.push("seed-admins");
      },
      seedQuotaPlans: async () => {
        calls.push("seed-plans");
      },
      migrateAllWorkspaces: async () => {
        calls.push("migrate-workspaces");
        return { total: 0, migrated: [], held: [] };
      },
      createApp: () => {
        calls.push("create-app");
        return { fetch: () => new Response("ok") };
      },
      serve: () => {
        calls.push("listen");
        return { stop: () => calls.push("stop") };
      },
      startReconcileLoop: () => {
        calls.push("reconcile-loop");
        throw new Error("reconcile loop boot boom");
      },
      closeRootConnection: async () => {
        calls.push("close-root");
      },
    });

    // 心跳启动抛错被吞：server 仍正常返回、已监听
    expect(running.server).toBeDefined();
    expect(calls).toEqual([
      "create-app",
      "quota-http",
      "init-root",
      "quota-root-info",
      "ensure-system-schema",
      "seed-admins",
      "seed-plans",
      "migrate-workspaces",
      "listen",
      "reconcile-loop",
    ]);

    // shutdown 不应因缺少 loop handle 而崩
    await running.shutdown("SIGTERM");
    expect(calls).toContain("close-root");
  });

  test("stops the early listener and exits when workspace migration fails", async () => {
    const calls: string[] = [];

    await expect(
      startServer({
        host: "127.0.0.1",
        port: 18080,
        envName: "test",
        probeNativeQuotaHttp: async () => {
          calls.push("quota-http");
        },
        initRootConnection: async () => {
          calls.push("init-root");
        },
        verifyNativeQuotaRootHandshake: async () => {
          calls.push("quota-root-info");
        },
        ensureSystemSchema: async () => {
          calls.push("ensure-system-schema");
        },
        seedSystemAdmins: async () => {
          calls.push("seed-admins");
        },
        seedQuotaPlans: async () => {
          calls.push("seed-plans");
        },
        migrateAllWorkspaces: async () => {
          calls.push("migrate-workspaces");
          throw new Error("workspace migration failed on ws_broken (0/1 migrated before failure)");
        },
        createApp: () => {
          calls.push("create-app");
          return { fetch: () => new Response("ok") };
        },
        serve: () => {
          calls.push("listen");
          return { stop: () => calls.push("stop") };
        },
        closeRootConnection: async () => {
          calls.push("close-root");
        },
      }),
    ).rejects.toThrow("workspace migration failed");

    // 正常路径 boot 失败时进程必须退出：监听从未建立（绑定点在 boot 完成之后），
    // 对外从未服务过任何流量。
    expect(calls).toEqual([
      "create-app",
      "quota-http",
      "init-root",
      "quota-root-info",
      "ensure-system-schema",
      "seed-admins",
      "seed-plans",
      "migrate-workspaces",
    ]);
  });

  test("stops the early listener and exits when system schema seed fails", async () => {
    const calls: string[] = [];

    await expect(
      startServer({
        host: "127.0.0.1",
        port: 18080,
        envName: "test",
        probeNativeQuotaHttp: async () => {
          calls.push("quota-http");
        },
        initRootConnection: async () => {
          calls.push("init-root");
        },
        verifyNativeQuotaRootHandshake: async () => {
          calls.push("quota-root-info");
        },
        ensureSystemSchema: async () => {
          calls.push("ensure-system-schema");
          throw new Error("SurrealDB unavailable");
        },
        createApp: () => {
          calls.push("create-app");
          return { fetch: () => new Response("ok") };
        },
        serve: () => {
          calls.push("listen");
          return { stop: () => calls.push("stop") };
        },
        closeRootConnection: async () => {
          calls.push("close-root");
        },
      }),
    ).rejects.toThrow("SurrealDB unavailable");

    expect(calls).toEqual([
      "create-app",
      "quota-http",
      "init-root",
      "quota-root-info",
      "ensure-system-schema",
    ]);
  });

  test("把 app 的 websocket handler 透传给 Bun.serve（WS endpoint 才能升级）", async () => {
    const wsHandler = { open() {}, close() {}, message() {} };
    let servedWebSocket: unknown;

    await startServer({
      host: "127.0.0.1",
      port: 18080,
      envName: "test",
      probeNativeQuotaHttp: async () => {},
      initRootConnection: async () => {},
      verifyNativeQuotaRootHandshake: async () => {},
      ensureSystemSchema: async () => {},
      seedSystemAdmins: async () => {},
      seedQuotaPlans: async () => {},
      migrateAllWorkspaces: async () => ({ total: 0, migrated: [], held: [] }),
      createApp: () => ({ fetch: () => new Response("ok"), websocket: wsHandler }),
      serve: (options: { websocket?: unknown }) => {
        servedWebSocket = options.websocket;
        return { stop: () => {} };
      },
      closeRootConnection: async () => {},
    });

    expect(servedWebSocket).toBe(wsHandler);
  });

  test("capability gate failure keeps migrations, app, scope routes and listener unavailable", async () => {
    const calls: string[] = [];

    await expect(
      startServer({
        host: "127.0.0.1",
        port: 18080,
        envName: "test",
        probeNativeQuotaHttp: async () => {
          calls.push("quota-http");
          throw new Error("incompatible native quota capability");
        },
        initRootConnection: async () => {
          calls.push("init-root");
        },
        verifyNativeQuotaRootHandshake: async () => {
          calls.push("quota-root-info");
        },
        ensureSystemSchema: async () => {
          calls.push("ensure-system-schema");
        },
        seedSystemAdmins: async () => {
          calls.push("seed-admins");
        },
        seedQuotaPlans: async () => {
          calls.push("seed-plans");
        },
        migrateAllWorkspaces: async () => {
          calls.push("migrate-workspaces");
        },
        createApp: () => {
          calls.push("create-app");
          return { fetch: () => new Response("ok") };
        },
        serve: () => {
          calls.push("listen");
          return { stop() {} };
        },
      }),
    ).rejects.toThrow("incompatible native quota capability");

    // 不兼容硬失败：首轮即抛出，提前监听从未启动。
    expect(calls).toEqual(["create-app", "quota-http"]);
  });

  test("root INFO gate failure closes root and does not run schema migrations", async () => {
    const calls: string[] = [];

    await expect(
      startServer({
        host: "127.0.0.1",
        port: 18080,
        envName: "test",
        probeNativeQuotaHttp: async () => {
          calls.push("quota-http");
        },
        initRootConnection: async () => {
          calls.push("init-root");
        },
        verifyNativeQuotaRootHandshake: async () => {
          calls.push("quota-root-info");
          throw new Error("untrusted quota ledger");
        },
        closeRootConnection: async () => {
          calls.push("close-root");
        },
        ensureSystemSchema: async () => {
          calls.push("ensure-system-schema");
        },
        createApp: () => {
          calls.push("create-app");
          return { fetch: () => new Response("ok") };
        },
        serve: () => {
          calls.push("listen");
          return { stop() {} };
        },
      }),
    ).rejects.toThrow("untrusted quota ledger");

    expect(calls).toEqual([
      "create-app",
      "quota-http",
      "init-root",
      "quota-root-info",
      "close-root",
    ]);
  });

  test("db 首轮不可达：进入退避等待才提前监听，自愈后 listen 只发生一次", async () => {
    const calls: string[] = [];
    let probeAttempts = 0;

    const running = await startServer({
      host: "127.0.0.1",
      port: 18080,
      envName: "test",
      probeNativeQuotaHttp: async () => {
        probeAttempts += 1;
        calls.push("quota-http");
        if (probeAttempts === 1) {
          throw new NativeQuotaStartupGateError("capability", "request_failed", ["fetch failed: connection refused"]);
        }
      },
      initRootConnection: async () => {
        calls.push("init-root");
      },
      verifyNativeQuotaRootHandshake: async () => {
        calls.push("quota-root-info");
      },
      ensureSystemSchema: async () => {
        calls.push("ensure-system-schema");
      },
      seedSystemAdmins: async () => {},
      seedQuotaPlans: async () => {},
      migrateAllWorkspaces: async () => ({ total: 0, migrated: [], held: [] }),
      createApp: () => {
        calls.push("create-app");
        return { fetch: () => new Response("ok") };
      },
      serve: () => {
        calls.push("listen");
        return { stop: () => calls.push("stop") };
      },
      closeRootConnection: async () => {},
    }, );

    expect(running.server).toBeDefined();
    // 首轮失败后才提前监听：listen 落在第一次 quota-http 失败与第二次重试之间，
    // 全程只绑定一次；自愈后走完整 boot。
    expect(calls[0]).toBe("create-app");
    expect(calls[1]).toBe("quota-http");
    expect(calls[2]).toBe("listen");
    expect(calls[3]).toBe("quota-http");
    expect(calls.filter((c) => c === "listen")).toHaveLength(1);
    expect(calls).toContain("ensure-system-schema");
    await running.shutdown("SIGTERM");
  }, 10_000);

  test("db 等待路径下 boot 失败：提前建立的监听被停掉后退出", async () => {
    const calls: string[] = [];
    let probeAttempts = 0;

    await expect(
      startServer({
        host: "127.0.0.1",
        port: 18080,
        envName: "test",
        probeNativeQuotaHttp: async () => {
          probeAttempts += 1;
          calls.push("quota-http");
          if (probeAttempts === 1) {
            throw new NativeQuotaStartupGateError("capability", "request_failed", ["fetch failed: connection refused"]);
          }
        },
        initRootConnection: async () => {},
        verifyNativeQuotaRootHandshake: async () => {},
        ensureSystemSchema: async () => {
          calls.push("ensure-system-schema");
          throw new Error("schema boom");
        },
        createApp: () => ({ fetch: () => new Response("ok") }),
        serve: () => {
          calls.push("listen");
          return { stop: () => calls.push("stop") };
        },
        closeRootConnection: async () => {},
      }),
    ).rejects.toThrow("schema boom");

    // 提前监听已建立，boot 失败必须先停掉再退出，不留半开服务。
    expect(calls).toEqual(["quota-http", "listen", "quota-http", "ensure-system-schema", "stop"]);
  }, 10_000);
});

test("startup migration barrier stays non-ready without binding or running workers until complete", async () => {
  let finish!: () => void;
  let entered!: () => void;
  const barrier = new Promise<void>(resolve => { finish = resolve; });
  const arrival = new Promise<void>(resolve => { entered = resolve; });
  const calls: string[] = [];
  const boot = startServer({
    ...minimalDeps(),
    runStartupMigration: async migrate => { entered(); await barrier; await migrate(); },
    serve: () => { calls.push("listen"); return { stop: () => {} }; },
    startQuotaRuntime: () => { calls.push("quota"); return { stop: () => {} }; },
    backgroundWorkers: true,
  });
  await arrival;
  expect(startupPhase.current).toBe("booting");
  expect(calls).toEqual([]);
  finish();
  const running = await boot;
  try { expect(calls).toEqual(["quota", "listen"]); expect(startupPhase.current).toBe("ready"); }
  finally { await running.shutdown("SIGTERM"); }
});

test("failed startup migration observation never opens traffic and closes only its startup connections", async () => {
  const { StartupMigrationReadinessError } = await import("./db/startup-migration-readiness");
  const calls: string[] = [];
  try {
    await expect(startServer({ ...minimalDeps(),
      runStartupMigration: async () => { throw new StartupMigrationReadinessError("no-progress"); },
      serve: () => { calls.push("listen"); return { stop: () => {} }; },
      startQuotaRuntime: () => { calls.push("quota"); return { stop() {} }; },
      closeRootConnection: async () => { calls.push("root"); },
      closeHealthProbe: async () => { calls.push("probe"); },
      closeContentPublisherSession: async () => { calls.push("publisher"); },
      closeContentProjectionSession: async () => { calls.push("projection"); },
    })).rejects.toMatchObject({ reason: "no-progress" });
    expect(calls.sort()).toEqual(["probe", "projection", "publisher", "root"]);
    expect(startupPhase.current).toBe("booting");
  } finally { startupPhase.current = "ready"; }
});

function minimalDeps() {
  return {
    host: "127.0.0.1",
    port: 18080,
    envName: "test",
    probeNativeQuotaHttp: async () => {},
    initRootConnection: async () => {},
    verifyNativeQuotaRootHandshake: async () => {},
    ensureSystemSchema: async () => {},
    seedSystemAdmins: async () => {},
    seedQuotaPlans: async () => {},
    migrateAllWorkspaces: async () => ({ total: 0, migrated: [], held: [] }),
    createApp: () => ({ fetch: () => new Response("ok") }),
    startReconcileLoop: () => ({ stop: () => {} }),
  };
}

// production 分支（reusePort=true）不起单测：production 环境会拉起全部真实后台循环，
// 单测进程无法 boot——该分支由 reuseport-handover 集成测试与生产发布测量覆盖。
describe("reusePort wiring", () => {
  const boot = async (envName: "test" | "production", capture: { options?: Record<string, unknown> }) => {
    await startServer({
      host: "127.0.0.1",
      port: 18099,
      envName,
      probeNativeQuotaHttp: async () => {},
      initRootConnection: async () => {},
      verifyNativeQuotaRootHandshake: async () => {},
      ensureSystemSchema: async () => {},
      seedSystemAdmins: async () => {},
      seedQuotaPlans: async () => {},
      migrateAllWorkspaces: async () => ({ total: 0, migrated: [], held: [] }),
      createApp: () => ({ fetch: () => new Response("ok") }),
      serve: (options) => {
        capture.options = options as unknown as Record<string, unknown>;
        return { stop: () => {} };
      },
      closeRootConnection: async () => {},
    });
    startupPhase.current = "ready";
  };

  test("test 关闭 SO_REUSEPORT（防残留进程静默分流掩盖端口泄漏）", async () => {
    const capture: { options?: Record<string, unknown> } = {};
    await boot("test", capture);
    expect(capture.options?.reusePort).toBe(false);
  });
});
