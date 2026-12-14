/**
 * 启动阶段共享状态：HTTP 监听先于 db 就绪（崩溃循环改原地等待的架构前提），
 * 就绪前 /health 如实 503（starting/db-unreachable）、其余 API 503 + Retry-After。
 *
 * 默认 "ready"：createApp 的直接调用方（测试、acceptance harness）不经过
 * startServer 的等待编排，不能因为缺省值把全部既有测试关在 503 门外。
 * 生产入口 startServer 在创建应用前显式置为 db-waiting，就绪后翻回 ready。
 */
export type StartupPhase = "ready" | "db-waiting" | "booting";

export const startupPhase: { current: StartupPhase } = { current: "ready" };

export function startupPhaseReason(): "db-unreachable" | "booting" {
  return startupPhase.current === "db-waiting" ? "db-unreachable" : "booting";
}
