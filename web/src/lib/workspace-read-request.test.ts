import { expect, test } from "bun:test";
import { startupIntent, workspaceRequest, type ReadIntent } from "./workspace-read-request";

const limits = { firstMs: 20, totalMs: 200 };
function fixture(intent: ReadIntent, send: (signal: AbortSignal, n: number) => Promise<Response>,
  cfg: Partial<Pick<Parameters<typeof workspaceRequest>[0], "signal" | "current">> = {}, time = limits) {
  const ends: string[] = [], signals: AbortSignal[] = [];
  const run = workspaceRequest({
    intent, current: () => true, ...cfg,
    observe: () => ({ headers() {}, end: r => { ends.push(r); }, finish() {} }),
    send: s => { signals.push(s); return send(s, signals.length); }, read: async r => [r.status, await r.text()],
  }, time);
  return { run, ends, signals };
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

test("do not replace an aborted operation or issue a new fetch for a different identity", async () => {
  for (const cause of ["unmount", "session"] as const) {
    const c = new AbortController(); let current = true;
    const b = fixture("startup-read", stalled, { signal: c.signal, current: () => current });
    if (cause === "unmount") c.abort(); else current = false;
    await expect(b.run).rejects.toThrow(); expect(b.signals).toHaveLength(1);
    expect(b.ends).toEqual([cause === "unmount" ? "caller_abort" : "session_changed"]);
  }
});

test("known errors, immediate network failures and received headers with a slow body never retry", async () => {
  for (const status of [401, 403, 429, 503]) {
    const b = fixture("list-get", async () => new Response("", { status }));
    expect(await b.run).toEqual([status, ""]); expect(b.signals).toHaveLength(1);
  }
  const error = fixture("list-get", async () => { throw new TypeError("isolated network"); });
  await expect(error.run).rejects.toThrow(); expect(error.signals).toHaveLength(1);
  const slow = fixture("list-get", async signal => new Response(new ReadableStream({
    start(c) { signal.addEventListener("abort", () => c.error(new Error("stopped"))); },
  })), {}, { firstMs: 10, totalMs: 100 });
  await expect(slow.run).rejects.toThrow(); expect(slow.signals).toHaveLength(1); expect(slow.ends).toEqual(["deadline"]);
});
