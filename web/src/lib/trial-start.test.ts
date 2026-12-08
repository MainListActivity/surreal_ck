import { expect, test } from "bun:test";
import { startTrialWithRetry, type TrialStartRequest } from "./trial-start";

const original = {
  name: "Test workspace", slug: "test-workspace", accountKey: "test-account",
  key: "original-request", offerRevision: "pro_trial_revision:approved",
};
const policy = { initialDelayMs: 1, maxDelayMs: 2, timeoutMs: 1_000 };
const failure = (status: number, code: string) => Response.json({ error: { code, message: "details" } }, { status });

test("交付中和启动超时都重试原请求，直到返回工作区", async () => {
  const requests: TrialStartRequest[] = [];
  const responses = [
    failure(409, "trial-provisioning"),
    failure(503, "trial-start-timeout"),
    Response.json({ slug: original.slug }),
  ];
  let progress = 0;
  const result = await startTrialWithRetry(original, async request => {
    requests.push(request);
    return responses.shift()!;
  }, () => { progress++; }, new AbortController().signal, policy);
  expect(requests).toEqual([original, original, original]);
  expect(progress).toBe(2);
  expect(result.kind).toBe("success");
  if (result.kind === "success") expect(await result.response.json()).toEqual({ slug: original.slug });
});

test("开通冲突明确标记为可重试时继续提交原请求", async () => {
  const requests: TrialStartRequest[] = [];
  const codes = ["trial-claim-conflict", "workspace-provisioning-conflict"];
  const result = await startTrialWithRetry(original, async request => {
    requests.push(request);
    const code = codes.shift();
    return code ? Response.json({ error: { code, details: { retryable: true } } }, { status: 409 }) : Response.json({ slug: original.slug });
  }, () => {}, new AbortController().signal, policy);
  expect(result.kind).toBe("success");
  expect(requests).toEqual([original, original, original]);
});

test.each([
  [409, "workspace-provisioning-conflict"],
  [409, "trial-claim-conflict"],
  [409, "trial-slug-conflict"],
  [503, "trial-delivery-failed"],
  [409, "trial-start-timeout"],
  [503, "trial-provisioning"],
] as const)("仅重试约定的状态和错误码组合（%i %s）", async (status, code) => {
  const result = await startTrialWithRetry(original, async () => failure(status, code), () => {
    throw new Error("unexpected retry");
  }, new AbortController().signal, policy);
  expect(result).toEqual({ kind: "error", status, code, detail: "details" });
});

test("等待达到上限时取消在途请求并返回超时", async () => {
  let requestSignal: AbortSignal | undefined;
  const result = await startTrialWithRetry(original, (_, signal) => {
    requestSignal = signal;
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }, () => {}, new AbortController().signal, { ...policy, timeoutMs: 20 });
  expect(result).toEqual({ kind: "timeout" });
  expect(requestSignal?.aborted).toBe(true);
});

test("关闭对话框时不再发送重试", async () => {
  const lifetime = new AbortController();
  let attempts = 0;
  const result = startTrialWithRetry(original, async () => {
    attempts++;
    return failure(409, "trial-provisioning");
  }, () => lifetime.abort(), lifetime.signal, policy);
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(attempts).toBe(1);
});
