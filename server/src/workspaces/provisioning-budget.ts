import { AtomicConflictTimeout } from "../db/atomic-conflict-retry";
import { withDeadline } from "../db/operation-deadline";

export const PROVISIONING_BUDGET_MS = 300_000;

export class ProvisioningBudget {
  private deadline: number;
  private readonly timeout = new AtomicConflictTimeout();

  constructor(private readonly clock: () => number = () => performance.now()) {
    this.deadline = clock() + PROVISIONING_BUDGET_MS;
  }

  // 排队等待不计入预算：开通在模板阶段门前排队时，重试与超时预算按实际开工后的时长计。
  resetDeadline(): void {
    this.deadline = this.clock() + PROVISIONING_BUDGET_MS;
  }

  remaining(): number {
    const remaining = Math.ceil(this.deadline - this.clock());
    if (remaining <= 0) throw this.timeout;
    return remaining;
  }

  async run<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const result = await withDeadline(this.remaining(), this.timeout, run);
    this.remaining();
    return result;
  }
}
