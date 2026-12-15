import { stableSha256 } from "../quota/canonical";
import { sendCompanyOpsAlert, type OpsAlert } from "./ops-alert";

export type ConvergenceOpsAlertItem = Readonly<{
  /** 进程内对象级去重键；不进入告警正文。 */
  objectKey: string;
  slug: string;
  stage: string;
  createdAt: string | null;
  result: string;
}>;

export type ConvergenceOpsAlertInput = Readonly<{
  converger: "workspace-provisioning" | "ops-invitation";
  items: readonly ConvergenceOpsAlertItem[];
}>;

export type ConvergenceOpsAlertSink = (input: ConvergenceOpsAlertInput) => Promise<void>;
export type ConvergenceOpsAlertSend = typeof sendCompanyOpsAlert;
const MAX_ALERT_ITEMS = 20;

function alertTitle(converger: ConvergenceOpsAlertInput["converger"], count: number, blocked: number): string {
  if (blocked > 0) return `工作区开通收敛：有 ${blocked} 个补偿无法核实归属，需运营人工处理`;
  return converger === "workspace-provisioning"
    ? `工作区开通收敛：已补偿清理 ${count} 个卡住开通`
    : `邀请开通收敛：已标记 ${count} 个可重试失败`;
}

export function buildConvergenceOpsAlert(input: ConvergenceOpsAlertInput): OpsAlert | null {
  if (input.items.length === 0) return null;
  const fingerprint = stableSha256(JSON.stringify(
    input.items.map(item => [item.objectKey, item.result]).sort(),
  )).slice(0, 32);
  return {
    key: `${input.converger}:convergence:${fingerprint}`,
    severity: "warning",
    title: alertTitle(input.converger, input.items.length, input.items.filter(item => item.result === "ownership-unverified").length),
    detail: {
      converger: input.converger,
      count: input.items.length,
      items: input.items.slice(0, MAX_ALERT_ITEMS).map(({ slug, stage, createdAt, result }) => ({ slug, stage, createdAt, result })),
      omittedItems: Math.max(0, input.items.length - MAX_ALERT_ITEMS),
    },
  };
}

/**
 * 收敛告警 sink：按轮只发一条汇总；对象级记忆避免同一对象在同一进程重复告警。
 * 底层公司出口已经只做 best-effort 并吞掉发送失败；这里再兜底，保证任何告警异常都不影响收敛。
 */
export function createConvergenceOpsAlertSink({
  send = sendCompanyOpsAlert,
  logError = console.error,
}: {
  send?: typeof sendCompanyOpsAlert;
  logError?: (message: string, details: Record<string, unknown>) => void;
} = {}): ConvergenceOpsAlertSink {
  const alertedObjects = new Set<string>();
  return async input => {
    const dedupeKey = (item: ConvergenceOpsAlertItem) => `${input.converger}:${item.objectKey}:${item.result}`;
    const items = input.items.filter(item => !alertedObjects.has(dedupeKey(item)));
    if (items.length === 0) return;
    const alert = buildConvergenceOpsAlert({ ...input, items });
    if (!alert) return;
    try {
      await send(alert);
      for (const item of items) alertedObjects.add(dedupeKey(item));
    } catch (cause) {
      logError("[ops-alert] 收敛告警发送失败", {
        key: alert.key,
        reason: cause instanceof Error ? cause.message : String(cause),
      });
    }
  };
}
