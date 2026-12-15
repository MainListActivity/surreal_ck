import { describe, expect, test } from "bun:test";
import { createHealthRoutes } from "./health";
import { startupPhase } from "../startup-state";

function request(routes: ReturnType<typeof createHealthRoutes>) {
  return routes.request("/health");
}

const up = async () => true;
const down = async () => false;

describe("health route", () => {
  for (const path of ["/health", "/api/health"]) {
    test(path + " 禁缓存；同实例启动、断库、拒绝、卡住、恢复均如实反映", async () => {
      let probe = up;
      let root = up;
      const routes = createHealthRoutes({
        checkHealthProbe: () => probe(),
        checkRootConnection: () => root(),
        probeBudgetMs: 20,
      });
      const read = async (status: number, payload: Record<string, string>) => {
        const response = await routes.request(path);
        expect(response.status).toBe(status);
        expect(response.headers.get("cache-control")).toBe("no-store");
        const body = await response.json();
        expect(body).toMatchObject(payload);
        expect(JSON.stringify(body)).not.toContain("private fixture");
      };
      const was = startupPhase.current;
      try {
        startupPhase.current = "db-waiting";
        await read(503, { status: "starting" });
      } finally {
        startupPhase.current = was;
      }
      const ready = { status: "ok", surrealdb: "up" };
      const unavailable = { status: "degraded", surrealdb: "down" };
      await read(200, ready);
      probe = down;
      await read(503, unavailable);
      probe = up;
      root = async () => { throw new Error("private fixture"); };
      await read(503, unavailable);
      root = () => new Promise<boolean>(() => {});
      await read(503, unavailable);
      root = up;
      await read(200, ready);
    });
  }

  test("探测连接与业务 root 连接均为真时报告 status=ok / surrealdb=up", async () => {
    const calls: Array<number | undefined> = [];
    const routes = createHealthRoutes({
      checkHealthProbe: async (timeoutMs) => {
        calls.push(timeoutMs);
        return true;
      },
      checkRootConnection: async (timeoutMs) => {
        calls.push(timeoutMs);
        return true;
      },
    });

    const response = await request(routes);

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.surrealdb).toBe("up");
    expect(body).toHaveProperty("quotaWorker");
    expect(body).toHaveProperty("uptimeSec");
    // 两条连接各沿用 5s 预算。
    expect(calls.sort()).toEqual([5000, 5000]);
    // pid 头是发布脚本同端口交接的身份化探测依据（sha 头需构建产物，测试环境无）。
    expect(response.headers.get("x-origin-pid")).toBe(String(process.pid));
  });

  test("/api/health 与 /health 返回同一份健康报告", async () => {
    const routes = createHealthRoutes({ checkHealthProbe: up, checkRootConnection: down });

    const response = await routes.request("/api/health");

    // surrealdb=down 即 503（readiness 语义），body 照常承载明细。
    expect(response.status).toBe(503);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe("degraded");
    expect(body.surrealdb).toBe("down");
  });

  test("surrealdb=down 时 HTTP 503，db 恢复后回 200", async () => {
    for (const [probe, root, expected] of [[down, up, 503], [up, down, 503], [down, down, 503], [up, up, 200]] as const) {
      const routes = createHealthRoutes({ checkHealthProbe: probe, checkRootConnection: root });
      const response = await routes.request("/health");
      expect(response.status).toBe(expected);
    }
  });

  test("探测连接失败 → 如实 down（演练断连对象的失败即 /health down）", async () => {
    const routes = createHealthRoutes({
      checkHealthProbe: down,
      checkRootConnection: up,
    });

    const body = (await (await request(routes)).json()) as Record<string, unknown>;
    expect(body.status).toBe("degraded");
    expect(body.surrealdb).toBe("down");
  });

  test("业务 root 连接失败 → 如实 down（业务信号不丢，不常 ok）", async () => {
    const routes = createHealthRoutes({
      checkHealthProbe: up,
      checkRootConnection: down,
    });

    const body = (await (await request(routes)).json()) as Record<string, unknown>;
    expect(body.status).toBe("degraded");
    expect(body.surrealdb).toBe("down");
  });

  test("两条连接都失败 → degraded / down", async () => {
    const routes = createHealthRoutes({
      checkHealthProbe: down,
      checkRootConnection: down,
    });

    const body = (await (await request(routes)).json()) as Record<string, unknown>;
    expect(body.status).toBe("degraded");
    expect(body.surrealdb).toBe("down");
  });

  test("数据库正常但功能配置缺失 → status degraded 且只暴露功能标识", async () => {
    const routes = createHealthRoutes({
      checkHealthProbe: up,
      checkRootConnection: up,
      auditConfig: () => ({
        misconfigured: [{ feature: "meeting-guest", missingKeys: ["MEETING_GUEST_ORIGIN"], gate: true, mode: "required" }],
        featuresOff: [],
      }),
    });

    const response = await request(routes);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      surrealdb: string;
      config: { ok: boolean; featuresMisconfigured: string[]; featuresOff: string[] };
    };
    expect(body.status).toBe("degraded");
    expect(body.surrealdb).toBe("up");
    expect(body.config).toEqual({ ok: false, featuresMisconfigured: ["meeting-guest"], featuresOff: [] });
    expect(JSON.stringify(body)).not.toContain("MEETING_GUEST_ORIGIN");
  });

  test("数据库与功能配置都正常 → config.ok=true 且不拉低 status", async () => {
    const routes = createHealthRoutes({
      checkHealthProbe: up,
      checkRootConnection: up,
      auditConfig: () => ({ misconfigured: [], featuresOff: [] }),
    });

    const body = (await (await request(routes)).json()) as {
      status: string;
      config: { ok: boolean; featuresMisconfigured: string[]; featuresOff: string[] };
    };
    expect(body.status).toBe("ok");
    expect(body.config).toEqual({ ok: true, featuresMisconfigured: [], featuresOff: [] });
  });

  test("可选能力关闭只进入 featuresOff，不拉低 status", async () => {
    const routes = createHealthRoutes({
      checkHealthProbe: up,
      checkRootConnection: up,
      auditConfig: () => ({ misconfigured: [], featuresOff: ["ai-decision-model"] }),
    });

    const body = (await (await request(routes)).json()) as {
      status: string;
      config: { ok: boolean; featuresMisconfigured: string[]; featuresOff: string[] };
    };
    expect(body.status).toBe("ok");
    expect(body.config).toEqual({ ok: true, featuresMisconfigured: [], featuresOff: ["ai-decision-model"] });
  });
});
