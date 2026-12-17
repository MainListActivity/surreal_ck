import { Hono } from "hono";
import { checkRootConnection } from "../db/root-connection";
import { checkHealthProbe } from "../db/health-probe";
import { withDeadline } from "../db/operation-deadline";
import { getWorkerLivenessSnapshot } from "../quota/worker-liveness";
import type { AppBindings } from "../hono-types";
import { env } from "../env";
import { auditFeatureConfig, type FeatureConfigAudit } from "../config/feature-config";
import { startupPhase, startupPhaseReason } from "../startup-state";
import { originRelease } from "../ops/runtime-version";

const startedAt = Date.now();

export type HealthRoutesDeps = {
  /** 生产用真实 root 连接探测；测试注入可控实现。 */
  checkRootConnection?: (timeoutMs?: number) => Promise<boolean>;
  /** 生产用 /health 专用探测连接；测试注入可控实现。 */
  checkHealthProbe?: (timeoutMs?: number) => Promise<boolean>;
  /** 生产默认读进程 env；测试注入固定结果，避免测试环境密钥清单影响连接语义。 */
  auditConfig?: () => FeatureConfigAudit;
  /** 整体响应预算；只用于隔离测试缩短等待。 */
  probeBudgetMs?: number;
};

/**
 * /health 如实反映 surrealdb **当前真实可达性**：探测连接（/health 专用，
 * 受控演练的断开对象）与业务 root 连接（session pool / quotaWorker）任一
 * 实测失败即如实 down——半开探测、失败才单飞重连并按结果报告，瞬断自愈、
 * 真实降级如实 down，绝不常 ok。
 */
export function createHealthRoutes(deps: HealthRoutesDeps = {}) {
  const checkRoot = deps.checkRootConnection ?? checkRootConnection;
  const checkProbe = deps.checkHealthProbe ?? checkHealthProbe;
  const auditConfig = deps.auditConfig ?? (() => env.NODE_ENV === "production" ? auditFeatureConfig(env) : { misconfigured: [], featuresOff: [] });
  const routes = new Hono<AppBindings>();

  // /api/health 是 /health 的别名，供只转发 /api/* 的探针使用。
  routes.on("GET", ["/health", "/api/health"], async (c) => {
    c.header("Cache-Control", "no-store");
    // 启动等待期如实 503：db 未就绪或 boot 步骤进行中，探测连接尚未建立，
    // 不能按稳态逻辑误报——503 让发布闸与探针都按「未就绪」处理而非「已降级」。
    if (startupPhase.current !== "ready") {
      return c.json({
        status: "starting",
        reason: startupPhaseReason(),
        startupPhase: startupPhase.current,
      }, 503);
    }
    // 单条查询的 5s 不含断线重连。外层在发布探针 5s 超时前明确返回 503；
    // 仅停止等待，不中断共享连接管理器的单飞重连。拒绝和超时均不暴露异常。
    const surrealUp = await withDeadline(deps.probeBudgetMs ?? 4500, new Error("health deadline"), async () => {
      const [probe, root] = await Promise.all([checkProbe(5000), checkRoot(5000)]);
      return probe && root;
    }).catch(() => false);
    // worker 存活性与 DB 可达性分开报告：控制面环路挂起/连续报错时
    // quotaWorker.ok=false 让部署验收与 QA 不再把「/health 正常」误读为
    // 「worker 正常」。配置缺陷/关闭项只按功能标识汇总，绝不输出配置值。
    // 响应头携带构建 sha 与 pid：同端口交接（SO_REUSEPORT）期间发布脚本据此
    // 区分新旧进程——健康探针命中分发组内任一 socket 都返回 200，只有 sha+pid
    // 能证实目标进程已进入内核分发组且单独健康。两者均为非敏感标识。
    if (originRelease.sha) c.header("x-origin-release", originRelease.sha);
    c.header("x-origin-pid", String(process.pid));
    const worker = getWorkerLivenessSnapshot();
    const configAudit = auditConfig();
    const configOk = configAudit.misconfigured.length === 0;

    // surrealdb 不可达即 HTTP 503：db 下线时绝大多数 API 事实不可服务，
    // 标准 readiness 语义让只看状态码的拨测/主动健康检查如实判 down；
    // config/quotaWorker 降级维持 200——API 仍在服务，降级信号由 body 承载。
    return c.json({
      status: surrealUp && configOk ? "ok" : "degraded",
      surrealdb: surrealUp ? "up" : "down",
      config: {
        ok: configOk,
        // 只暴露稳定功能标识，不暴露 env 键值、密钥片段或主机路径。
        featuresMisconfigured: configAudit.misconfigured.map((gap) => gap.feature),
        // optional/conditional 能力缺省关闭是受支持配置，不属于降级。
        featuresOff: configAudit.featuresOff,
      },
      quotaWorker: {
        ok: worker.ok,
        loops: worker.loops.map((loop) => ({
          loop: loop.loop,
          ok: loop.ok,
          ticks: loop.ticks,
          secondsSinceLastSuccess: loop.secondsSinceLastSuccess,
          consecutiveErrors: loop.consecutiveErrors,
          lastError: loop.lastError,
        })),
      },
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    }, surrealUp ? 200 : 503);
  });

  return routes;
}

export const healthRoutes = createHealthRoutes();
