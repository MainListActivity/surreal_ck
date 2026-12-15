import { AtomicConflictTimeout } from "../db/atomic-conflict-retry";
import { withDeadline } from "../db/operation-deadline";

export const PROVISIONING_BUDGET_MS = 300_000;

export class ProvisioningBudget {
  private deadline: number;
  private readonly timeout = new AtomicConflictTimeout();
  private readonly ownership = new AbortController();

  constructor(private readonly clock: () => number = () => performance.now()) {
    this.deadline = clock() + PROVISIONING_BUDGET_MS;
  }

  // 排队等待不计入预算：开通在模板阶段门前排队时，重试与超时预算按实际开工后的时长计。
  resetDeadline(): void {
    this.deadline = this.clock() + PROVISIONING_BUDGET_MS;
  }

  remaining(): number {
    this.ownership.signal.throwIfAborted();
    const remaining = Math.ceil(this.deadline - this.clock());
    if (remaining <= 0) throw this.timeout;
    return remaining;
  }

  async run<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    try {
      const result = await withDeadline(this.remaining(), this.timeout, signal =>
        run(AbortSignal.any([signal, this.ownership.signal])));
      this.remaining();
      return result;
    } catch (error) {
      this.ownership.signal.throwIfAborted();
      throw error;
    }
  }

  loseLease(error: Error): void {
    this.ownership.abort(error);
  }
}
