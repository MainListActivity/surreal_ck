import { deliverCompanyOpsAlert, type OpsAlert } from "../ops-alert/ops-alert";

export const PERSISTENCE_MS = 30 * 60_000;
const issues = {
  conflict: "工作区备用池持续写冲突",
  unregistered: "存在未登记的备用工作区",
  backup: "无法检查备份运行目录",
};
type Issue = keyof typeof issues;
type Delivery = { alert: OpsAlert; sent?: boolean; confirm?: () => Promise<void> };

// 每类独立投递。故障和恢复按序，出口长时间不可用时合并重复的状态切换。
export class ReserveAlerts {
  private readonly since = new Map<Issue, number>();
  private readonly queues = new Map<string, Delivery[]>();
  private readonly sending = new Set<string>();
  private readonly delivered = new Map<string, number>();
  private failing = false;

  constructor(private readonly send = deliverCompanyOpsAlert, private readonly now = Date.now) {}

  private enqueue(group: string, delivery: Delivery) {
    const queue = this.queues.get(group) ?? [];
    if (queue.at(-1)?.alert.key === delivery.alert.key) return;
    if (queue.length === 3) queue.pop();
    if (queue.at(-1)?.alert.key !== delivery.alert.key) queue.push(delivery);
    this.queues.set(group, queue);
  }

  empty(confirm: () => Promise<void>) {
    this.enqueue("empty", { confirm, alert: {
      key: "workspace-reserve-empty", severity: "warning", title: "工作区备用池已连续为空 30 分钟",
      detail: { count: 0, threshold: 30 },
    } });
  }

  observe(issue: Issue, persists: boolean, at = this.now()) {
    if (!persists) {
      this.since.delete(issue);
      this.delivered.delete(issue);
      return;
    }
    if (!this.since.has(issue)) this.since.set(issue, at);
    if (at - this.since.get(issue)! < PERSISTENCE_MS || this.delivered.has(issue)) return;
    this.enqueue(issue, { alert: {
      key: "workspace-reserve-" + issue, severity: "warning", title: issues[issue] + "已持续 30 分钟",
      detail: { threshold: 30 },
    } });
  }

  failure(error: unknown) {
    this.failing = true;
    if (this.now() - (this.delivered.get("refill") ?? -Infinity) < PERSISTENCE_MS) return;
    this.enqueue("refill", { alert: {
      key: "workspace-reserve-refill-failed", severity: "critical", title: "工作区备用池补充失败，将自动重试",
      detail: { error: error instanceof Error ? error.name : "unknown", retryInMs: 15_000 },
    } });
  }

  recovered() {
    if (!this.failing) return;
    this.failing = false;
    this.delivered.delete("refill");
    this.enqueue("refill", { alert: {
      key: "workspace-reserve-refill-recovered", severity: "info", title: "工作区备用池补充已恢复",
      detail: { retryInMs: 15_000 },
    } });
  }

  async flush() {
    await Promise.all([...this.queues].map(async ([group, queue]) => {
      const current = queue[0];
      if (!current || this.sending.has(group)) return;
      this.sending.add(group);
      try {
        if (!current.sent) await this.send(current.alert);
        current.sent = true;
        await current.confirm?.();
        queue.shift();
        if (group === "refill" ? current.alert.severity === "critical" && this.failing && !queue.length
          : this.since.has(group as Issue)) this.delivered.set(group, this.now());
      } catch {
        console.error("[reserve] company alert pending retry", { key: current.alert.key });
      } finally {
        this.sending.delete(group);
      }
    }));
  }
}
