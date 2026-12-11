import { expect, test } from "bun:test";
import { retryAfterMs, retryDelay } from "./renewal-http";
import { atomicRescopeRenewal } from "./renewal-rescope";
import { silentRenewal } from "./silent-renew";

test("Retry-After supports seconds/date and bounds malformed, zero and excessive delay", () => {
  expect(retryAfterMs("120", 0)).toBe(120_000);
  expect(retryAfterMs(new Date(180_000).toUTCString(), 0)).toBe(180_000);
  expect(retryAfterMs(null, 0)).toBe(60_000);
  expect(retryAfterMs("0", 0)).toBe(60_000);
  expect(retryAfterMs("86400", 0)).toBe(1_800_000);
});

test("scope exchange distinguishes 429 from 503 and explicit denial", async () => {
  for (const [status, expected] of [[429,"throttled"],[503,"upstream"],[403,"rejected"]] as const) {
    const result = await atomicRescopeRenewal({
      candidateToken: "synthetic", lockedDbName: "a", expectedNamespace: "n", expectedSubject: "s",
      expectedAccess:"participant", expectedIssuer:"issuer", current:()=>true, apiBase:"https://example.invalid",
      authenticateOnConnection: () => { throw Error("unexpected"); },
      fetchFn: (async () => new Response(null, {status, headers:{"retry-after":"120"}})) as typeof fetch,
    });
    expect(result.kind).toBe(expected);
    if (result.kind === "throttled") expect(result.retryMs).toBe(120_000);
  }
});

test("cancelling a pending iframe removes it and its listener without waiting for timeout/exchange", async () => {
  const added = Promise.withResolvers<void>();
  const listeners = new Set<unknown>();
  let removed = 0, fetched = 0;
  const frame = {style:{}, src:"", contentWindow:{}, setAttribute(){}, remove(){removed++;}};
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  try {
    Object.defineProperty(globalThis, "window", { configurable:true, value: {
      addEventListener(_type:string,fn:unknown){listeners.add(fn);},
      removeEventListener(_type:string,fn:unknown){listeners.delete(fn);},
    }});
    Object.defineProperty(globalThis, "document", {configurable:true,value:{
      createElement:()=>frame, body:{appendChild(){added.resolve();}},
    }});
    const ctrl=new AbortController();
    const run=silentRenewal({issuer:"https://issuer.invalid", clientId:"test", audience:"test",
      redirectUri:"https://web.invalid/cb", expectedSubject:"test",tokenEndpoint:"https://web.invalid/token",
      signal:ctrl.signal,fetchFn:(async()=>{fetched++;throw Error("unexpected");}) as typeof fetch});
    await added.promise; expect(listeners.size).toBe(1); ctrl.abort();
    expect(await run).toEqual({kind:"transient",reason:"cancelled"});
    expect([removed,listeners.size,fetched]).toEqual([1,0,0]);
  } finally {
    if (oldWindow) Object.defineProperty(globalThis,"window",oldWindow); else Reflect.deleteProperty(globalThis,"window");
    if (oldDocument) Object.defineProperty(globalThis,"document",oldDocument); else Reflect.deleteProperty(globalThis,"document");
  }
});

test("scope timeout and network failures remain distinct, with bounded category budgets", async () => {
  for (const [error,kind] of [[new DOMException("deadline","TimeoutError"),"timeout"],[new TypeError("network"),"failed"]] as const) {
    const result=await atomicRescopeRenewal({ candidateToken:"test",lockedDbName:"a",expectedNamespace:"n",
      expectedSubject:"s",expectedAccess:"admin",expectedIssuer:"i",current:()=>true,apiBase:"https://example.invalid",
      authenticateOnConnection:()=>{throw Error("unexpected");},fetchFn:(async()=>{throw error;}) as typeof fetch});
    expect(result.kind).toBe(kind);
  }
  expect([retryDelay("failed"),retryDelay("timeout"),retryDelay("upstream"),retryDelay("rejected")])
    .toEqual([30_000,60_000,120_000,1_800_000]);
});
