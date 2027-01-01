import { expect, test } from "bun:test";
import { startupIntent, workspaceRequest, type ReadIntent } from "./workspace-read-request";

const limits = { firstMs: 20, totalMs: 200 };
function fixture(intent: ReadIntent, send: (signal: AbortSignal, n: number) => Promise<Response>,
  cfg: Partial<Pick<Parameters<typeof workspaceRequest>[0], "signal" | "current" | "onRetry">> = {}, time: typeof limits & { secondMs?: number } = limits) {
  const ends: string[] = [], phases: string[] = [], signals: AbortSignal[] = [];
  const run = workspaceRequest({
    intent, current: () => true, ...cfg,
    observe: () => {
      let phase = "before_headers";
      return { headers() { phase = "after_headers"; }, end(r) { ends.push(r); phases.push(phase); }, finish() {} };
    },
    send: s => { signals.push(s); return send(s, signals.length); }, read: async r => [r.status, await r.text()],
  }, time);
  return { run, ends, phases, signals };
}
const stalled = () => new Promise<Response>(() => {});

test("only the two known JSON byte shapes are replay-safe; mixed, future and selection modes are not", () => {
  for (const x of ['{"listOnly":true}', '{"recheckSlug":"a-b_1"}']) expect(startupIntent(x)).toBe("startup-read");
  for (const x of ['{}', '{"workspaceSlug":"a"}', '{"listOnly":true,"workspaceSlug":"a"}', '{"listOnly":true,"future":1}',
    '{"recheckSlug":"bad/slash"}', '{"recheckSlug":""}', '{"listOnly":false}', '{"recheckSlug":"a","listOnly":true}']) expect(startupIntent(x)).toBe("single-attempt");
});

test("first slow headers are abandoned once; late replies cannot win", async () => {
  const reply = Promise.withResolvers<Response>();
  const b = fixture("startup-read", async (_, n) => {
    if (n === 1) return reply.promise;
    reply.resolve(new Response("late")); return new Response("second");
  });
  expect(await b.run).toEqual([200, "second"]);
  expect(b.ends).toEqual(["read_retry"]); expect(b.signals).toHaveLength(2);
  expect(b.signals[0]?.aborted).toBe(true); expect(b.signals[0]).not.toBe(b.signals[1]);
});

test("one deadline even if both transmissions stall; no replacement for unsafe intents", async () => {
  await Promise.all((["list-get", "single-attempt"] as const).map(async intent => {
    const b = fixture(intent, stalled, {}, { firstMs: 25, totalMs: 100 });
    await expect(b.run).rejects.toThrow();
    expect(b.signals).toHaveLength(intent === "list-get" ? 2 : 1);
    expect(b.signals.every(s => s.aborted)).toBe(true);
    expect(b.ends).toEqual(intent === "list-get" ? ["read_retry", "deadline"] : ["deadline"]);
  }));
});

test("runtime intent not explicitly classified as read-only is not replayed", async () => {
  const b = fixture("unknown-runtime-intent" as ReadIntent, stalled, {}, { firstMs: 10, totalMs: 50 });
  await expect(b.run).rejects.toThrow();
  expect(b.signals).toHaveLength(1); expect(b.ends).toEqual(["deadline"]);
});

test("do not replace an aborted operation or issue a new fetch for a different identity", async () => {
  for (const cause of ["unmount", "session"] as const) {
    const c = new AbortController(); let current = true;
    const b = fixture("startup-read", stalled, { signal: c.signal, current: () => current });
    if (cause === "unmount") c.abort(); else current = false;
    await expect(b.run).rejects.toThrow(); expect(b.signals).toHaveLength(1);
    expect(b.ends).toEqual([cause === "unmount" ? "caller_abort" : "session_changed"]);
  }
});

function partial(signal: AbortSignal, status = 200) {
  return new Response(new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode("partial body"));
      signal.addEventListener("abort", () => c.error(new DOMException("Stopped", "AbortError")), { once: true });
    },
  }), { status });
}

test("a successful partial response body is abandoned once, with after_headers telemetry", async () => {
  const b = fixture("list-get", async (signal, n) => n === 1 ? partial(signal) : new Response("second"));
  expect(await b.run).toEqual([200, "second"]);
  expect(b.ends).toEqual(["read_retry"]); expect(b.phases).toEqual(["after_headers"]);
  expect(b.signals).toHaveLength(2); expect(b.signals[0]?.aborted).toBe(true);
});

test("one deadline for two partial bodies; never retry a mutating operation after headers", async () => {
  await Promise.all((["startup-read", "single-attempt"] as const).map(async intent => {
    const b = fixture(intent, async signal => partial(signal), {}, { firstMs: 25, totalMs: 100 });
    await expect(b.run).rejects.toThrow();
    expect(b.signals).toHaveLength(intent === "startup-read" ? 2 : 1);
    expect(b.ends).toEqual(intent === "startup-read" ? ["read_retry", "deadline"] : ["deadline"]);
  }));
});

test("session or page cancellation during a partial body is not a retry", async () => {
  for (const cause of ["unmount", "session"] as const) {
    const c = new AbortController(); let current = true;
    const b = fixture("startup-read", async signal => partial(signal), { signal: c.signal, current: () => current });
    await Promise.resolve(); // send() has already started this attempt.
    if (cause === "unmount") c.abort(); else current = false;
    await expect(b.run).rejects.toThrow(); expect(b.signals).toHaveLength(1);
    expect(b.ends).toEqual([cause === "unmount" ? "caller_abort" : "session_changed"]);
  }
});

test("no retry for known business errors even with a slow error body, or for immediate network errors", async () => {
  for (const status of [401, 403, 409, 429, 503]) {
    const b = fixture("list-get", async () => new Response("", { status }));
    expect(await b.run).toEqual([status, ""]); expect(b.signals).toHaveLength(1);
  }
  const error = fixture("list-get", async () => { throw new TypeError("isolated network"); });
  await expect(error.run).rejects.toThrow(); expect(error.signals).toHaveLength(1);
  const slow = fixture("list-get", async signal => partial(signal, 403), {}, { firstMs: 10, totalMs: 100 });
  await expect(slow.run).rejects.toThrow(); expect(slow.signals).toHaveLength(1); expect(slow.ends).toEqual(["deadline"]);
  expect(slow.phases).toEqual(["after_headers"]);
});

const slowList = { firstMs: 20, secondMs: 35, totalMs: 240 };
test("slow list GET retries twice and reports progress until the confirmed list arrives", async () => {
  const progress: string[] = [];
  const b = fixture("list-get", async (signal, n) => {
    if (n === 1) return stalled();
    if (n === 2) return partial(signal);
    expect(progress).toEqual(["retrying"]);
    return new Response("confirmed");
  }, { onRetry() { progress.push("retrying"); return () => { progress.push("done"); }; } }, slowList);
  expect(await b.run).toEqual([200, "confirmed"]);
  expect(progress).toEqual(["retrying", "done"]);
  expect(b.signals.map(s => s.aborted)).toEqual([true, true, false]);
  expect(b.phases).toEqual(["before_headers", "after_headers"]);
});

test("extended list waits stop at denial, session change or the final deadline", async () => {
  let current = true;
  const changed = fixture("list-get", async (_, n) => {
    if (n === 2) current = false;
    return stalled();
  }, { current: () => current }, slowList);
  const denied = fixture("list-get", async (_, n) => n === 1 ? stalled() : new Response("", {status: 403}), {}, slowList);
  const timeout = fixture("list-get", stalled, {}, slowList);
  const receipt = fixture("selection-receipt", stalled, {}, slowList);
  const results = await Promise.allSettled([changed.run, denied.run, timeout.run, receipt.run]);
  expect(results.map(r => r.status)).toEqual(["rejected", "fulfilled", "rejected", "rejected"]);
  expect(results[1]).toEqual({status: "fulfilled", value: [403, ""]});
  expect(results[2]).toMatchObject({status: "rejected", reason: {message: "Workspace list timed out"}});
  expect(changed.ends).toEqual(["read_retry", "session_changed"]);
  expect(denied.signals).toHaveLength(2);
  expect(timeout.ends).toEqual(["read_retry", "read_retry", "deadline"]);
  expect(receipt.signals).toHaveLength(2);
});
