import { AsyncLocalStorage } from "node:async_hooks";

type Stage = "oidcVerified" | "requestParsed" | "workspaceVerified" | "callerVerified" | "deliveryClaimed"
  | "allowanceReserved" | "budgetBound" | "workflowStarted" | "originResponse" | "classifyStarted"
  | "classifyDone" | "agentStarted" | "agentContextReady" | "firstProgressPublished" | "firstTextPublished"
  | "streamOpened" | "streamAuthorized" | "firstProgressSent" | "firstTextSent";
type ModelKind = "decision" | "classify" | "answer";
type ModelMark = "call" | "returned" | "firstEvent" | "firstReasoning" | "firstText" | "firstTool";
type ModelTiming = { kind: ModelKind; streaming: boolean; ms: Partial<Record<ModelMark, number>> };
type StreamPart = { type: string; delta?: unknown };

const MAX_MODEL_TIMINGS = 8;
const scopeStorage = new AsyncLocalStorage<{ trace: ChatLatency; classification?: true }>();

/** 本轮 origin 单调时钟，不保留用户名、输入内容、模型名称、票据或 URL。终态复用 chat_delivery 既有写入。 */
export class ChatLatency {
  private readonly started: number;
  private readonly stages: Partial<Record<Stage, number>> = {};
  private readonly models: ModelTiming[] = [];
  private modelCalls = 0;
  constructor(private readonly now: () => number = () => performance.now()) { this.started = now(); }

  mark(stage: Stage): number {
    return this.stages[stage] ??= this.elapsed();
  }

  begin(kind: ModelKind, streaming: boolean): ModelTiming | undefined {
    this.modelCalls++;
    if (this.models.length >= MAX_MODEL_TIMINGS) return undefined;
    const timing: ModelTiming = { kind, streaming, ms: { call: this.elapsed() } };
    this.models.push(timing);
    return timing;
  }

  modelMark(timing: ModelTiming | undefined, mark: ModelMark): void {
    if (timing) timing.ms[mark] ??= this.elapsed();
  }

  observePart(timing: ModelTiming | undefined, part: StreamPart): void {
    if (!timing) return;
    // transport 元信息、stream-start 不冒充模型产出。推理和正文分别记首次。
    if (timing.ms.firstReasoning === undefined && part.type === "reasoning-delta" && typeof part.delta === "string" && part.delta.length) {
      this.modelMark(timing, "firstEvent");
      this.modelMark(timing, "firstReasoning");
    } else if (timing.ms.firstText === undefined && part.type === "text-delta" && typeof part.delta === "string" && part.delta.trim()) {
      this.modelMark(timing, "firstEvent");
      this.modelMark(timing, "firstText");
    } else if (timing.ms.firstTool === undefined && (part.type === "tool-input-start" || part.type === "tool-call")) {
      this.modelMark(timing, "firstEvent");
      this.modelMark(timing, "firstTool");
    }
  }

  snapshot() {
    return {
      version: 1,
      stages: { ...this.stages },
      models: this.models.map(row => ({ ...row, ms: { ...row.ms } })),
      modelCalls: this.modelCalls,
    };
  }

  private elapsed(): number { return Math.round(Math.max(0, this.now() - this.started) * 10) / 10; }
}

export const chatLatency = (): ChatLatency | undefined => scopeStorage.getStore()?.trace;
export function inChatLatency<T>(fn: () => T, trace = new ChatLatency()): T {
  return scopeStorage.run({ trace }, fn);
}
export function inChatClassification<T>(fn: () => T): T {
  const scope = scopeStorage.getStore();
  return scope ? scopeStorage.run({ trace: scope.trace, classification: true }, fn) : fn();
}
export function chatModelTiming(streaming: boolean) {
  const scope = scopeStorage.getStore();
  if (!scope) return undefined;
  const { trace } = scope;
  const timing = trace.begin(scope.classification ? "classify" : "answer", streaming);
  if (!timing) return undefined;
  return {
    returned: () => { trace.modelMark(timing, "returned"); },
    part: (part: StreamPart) => { trace.observePart(timing, part); },
  };
}
export async function timeChatDecision<T>(fn: () => Promise<T>): Promise<T> {
  const trace = chatLatency();
  const timing = trace?.begin("decision", false);
  try { return await fn(); }
  finally { trace?.modelMark(timing, "returned"); }
}
