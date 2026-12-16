import { ModelRouterLanguageModel } from "@mastra/core/llm";
import type { AiSettings } from "../../ai/mastra/agents/model-config";
import { buildModelConfig } from "../../ai/mastra/agents/model-config";
import type { AttemptTicket, InternalAiGate } from "./gate";
import { internalScope } from "./context";
import { chatModelTiming } from "../ai/chat-latency";
import { normalizeUsage, type Usage } from "./pricing";
type Options = Parameters<ModelRouterLanguageModel["doStream"]>[0];
type Result = Awaited<ReturnType<ModelRouterLanguageModel["doStream"]>>;
/** doGenerate 运行时结果的读取形状（LanguageModelV2 的 usage/response 元数据）；Mastra 声明为流式结果类型，故按此形状读取。 */
type GenerateShape = { usage?: Parameters<typeof normalizeUsage>[0]; response?: { id?: string; modelId?: string } | null };
/**
 * internal scope 下剥离 Mastra 多步回传的 reasoning part：openai-compatible 会把它上行成
 * reasoning_content，逐步重发全量推理既放大计量 input、又依赖上游对该入站字段的支持；
 * 剥离后请求形状与已验证的单步路径一致。其余未知 part 仍由门卫 fail-closed。
 */
function withoutReasoningEcho(options: Options): Options {
  return {
    ...options,
    prompt: options.prompt.map(message =>
      message.role === "assistant"
        ? { ...message, content: message.content.filter(part => part.type !== "reasoning") }
        : message),
  };
}
/** V2 provider调用seam：每模型step仅计一次finish，不再累计Mastra聚合usage。 */
export class InternalBudgetModel extends ModelRouterLanguageModel {
  constructor(private readonly settings: AiSettings, private readonly stage: string, private readonly gate?: InternalAiGate) { super(buildModelConfig(settings)); }
  override async doGenerate(options: Options): Promise<Result> { return this.invoke(options, false); }
  override async doStream(options: Options): Promise<Result> { return this.invoke(options, true); }
  private async invoke(options: Options, streaming: boolean): Promise<Result> {
    const scope = internalScope();
    const config = buildModelConfig(this.settings);
    if (scope && !this.gate) throw new Error("internal-ai-gate-unavailable");
    const endpoint = this.settings.baseUrl ?? "";
    const effective = scope ? withoutReasoningEcho(options) : options;
    // 先拒绝已知不能计费的格式：未发送，不占provider attempt名额。
    if (scope && (effective.tools?.some(t => t.type !== "function") || effective.prompt.some(m => m.role !== "system" && m.content.some(c => c.type !== "text" && c.type !== "tool-call" && c.type !== "tool-result" || (c.type === "tool-result" && !["text", "json", "error-text", "error-json"].includes(c.output.type)))) || (effective.providerOptions && Object.keys(effective.providerOptions).some(k => k !== "openai" || Object.keys(effective.providerOptions!.openai ?? {}).some(key => key !== "stream"))))) {
      throw new Error("internal-ai-input-format-unavailable");
    }
    const ticket = await this.gate?.begin(this.stage, config.providerId, config.modelId, endpoint);
    if (!ticket) {
      const timing = chatModelTiming(streaming);
      if (!timing) return streaming ? super.doStream(effective) : super.doGenerate(effective);
      if (!streaming) {
        try { return await super.doGenerate(effective); }
        finally { timing.returned(); }
      }
      const result = await super.doStream(effective);
      timing.returned();
      // 同流转发：不读出完整响应、不改变背压、取消仍传播到上游。
      return { ...result, stream: result.stream.pipeThrough(new TransformStream({
        transform(part, controller) { timing.part(part); controller.enqueue(part); },
      })) };
    }
    const capped = { ...effective, maxOutputTokens: Math.min(effective.maxOutputTokens ?? ticket.tariff.maxOutput, ticket.tariff.maxOutput) };
    if (!streaming) return this.generateOnce(ticket, capped);
    try {
      const timing = chatModelTiming(true);
      const result = await super.doStream(capped);
      timing?.returned();
      const reader = result.stream.getReader();
      let usage: Usage | null = null;
      let model: string | null = null;
      let request: string | null = null;
      let failed = false;
      let failure: string | null = null;
      let failureDetail: unknown = undefined;
      let ended = false;
      const finish = async (error: boolean, failureClass?: string, detail?: unknown) => {
        if (ended) return;
        ended = true;
        await this.gate!.finish(ticket, usage, model, request, failed || error, failureClass ?? failure, detail ?? failureDetail);
      };
      return { ...result, stream: new ReadableStream({
        async pull(controller) {
          try {
            const item = await reader.read();
            if (item.done) { await finish(false); controller.close(); return; }
            const part = item.value;
            timing?.part(part);
            if (part.type === "response-metadata") { model = part.modelId ?? null; request = part.id ?? null; }
            if (part.type === "finish") usage = normalizeUsage(part.usage);
            if (part.type === "error") { failed = true; failure = "provider-error"; failureDetail = part.error; }
            controller.enqueue(part);
          } catch (caught) { await finish(true, "stream-error", caught); controller.error(new Error("internal-ai-provider-stream-failed")); }
        },
        async cancel() { try { await reader.cancel(); } finally { await finish(true, "cancelled"); } },
      }) };
    } catch (error) {
      await this.gate!.finish(ticket, null, null, null, true, "provider-failed", error);
      throw new Error("internal-ai-provider-failed");
    }
  }
  /** 非流式调用：provider 结果直接携带 usage 与 response 元数据，一次结算；失败按原始错误分类，不重试。 */
  private async generateOnce(ticket: AttemptTicket, options: Options): Promise<Result> {
    let generated: GenerateShape;
    try {
      const timing = chatModelTiming(false);
      try { generated = await super.doGenerate(options) as unknown as GenerateShape; }
      finally { timing?.returned(); }
    } catch (error) {
      await this.gate!.finish(ticket, null, null, null, true, "provider-failed", error);
      throw new Error("internal-ai-provider-failed");
    }
    await this.gate!.finish(ticket, generated.usage ? normalizeUsage(generated.usage) : null, generated.response?.modelId ?? null, generated.response?.id ?? null, false);
    return generated as unknown as Result;
  }
}
export function buildAgentModel(settings: AiSettings, stage: string): ModelRouterLanguageModel { return new InternalBudgetModel(settings, stage, settings.internalAiGate); }
