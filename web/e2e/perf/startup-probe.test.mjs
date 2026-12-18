import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { collectStartup, options, readSample, summarizeStartup } from "./startup-probe.mjs";

test("default mode only opens the anonymous login entry; guided mode is explicitly synthetic", () => {
  assert.equal(options([]).mode, "public");
  assert.throws(() => options(["--mode", "guided"]));
  assert.throws(() => options(["--mode", "guided", "--workspace", "real-tenant"]));
  assert.equal(options(["--mode", "guided", "--workspace", "qa-fixture"]).mode, "guided");
  assert.throws(() => options(["--base", "https://l.maplayer.top/?forbidden=1"]));
  assert.throws(() => options(["--base", "https://other.example.test"]));
  assert.throws(() => options(["--profile", "toString"]));
});

test("transfer accounting includes completed redirect responses and never retains the query or frame", () => {
  const events = new EventEmitter();
  const sample = collectStartup(events);
  events.emit("Network.requestWillBeSent", {
    requestId: "doc", timestamp: 100, wallTime: 10, type: "Document",
    request: { url: "https://l.maplayer.top/" },
  });
  events.emit("Network.requestWillBeSent", {
    requestId: "doc", timestamp: 100.1, wallTime: 10.1, type: "Document",
    redirectResponse: { encodedDataLength: 220, location: "must-not-leak" },
    request: { url: "https://o.maplayer.top/t/ck/authorize?state=must-not-leak#must-not-leak" },
  });
  events.emit("Network.loadingFinished", { requestId: "doc", timestamp: 100.2, encodedDataLength: 400 });
  events.emit("Network.webSocketFrameSent", { timestamp: 100.21, response: { payloadData: "must-not-leak" } });
  const report = sample(10_000, 10_300);
  assert.equal(report.responseBytes, 620);
  assert.equal(report.documentRequests, 2);
  assert.equal(report.wssFramesSent, 1);
  assert.equal(report.gates.at(-1).kind, "authorize-document");
  assert(!JSON.stringify(report).includes("must-not-leak"));
  const median = summarizeStartup([{ login: report }, { login: { ...report, ms: 500 } }, { login: { ...report, ms: 200 } }]);
  assert.equal(median.login.median.ms, 300);
});


test("public read stops after seeing the login form", async () => {
  const events = new EventEmitter();
  events.send = async () => undefined;
  let opened = 0;
  let closed = 0;
  const page = {
    on() {},
    setDefaultTimeout() {},
    url: () => "https://auth.maplayer.top/t/ck/login?state=test-value",
    goto: async () => { opened++; },
    locator: () => ({
      first: () => ({
        waitFor: async () => undefined,
        click: async () => { throw new Error("must not click login"); },
      }),
    }),
  };
  const browser = {
    newContext: async () => ({
      newPage: async () => page,
      newCDPSession: async () => events,
      close: async () => { closed++; },
    }),
  };
  const run = await readSample(browser, options([]));
  assert.equal(run.ok, true);
  assert.deepEqual(Object.keys(run.row), ["login"]);
  assert.equal(opened, 1);
  assert.equal(closed, 1);
});

test("production mode cannot accept an automated login hook", async () => {
  const browser = { newContext: async () => { throw new Error("no browser must open"); } };
  const opts = options(["--mode", "guided", "--workspace", "qa-fixture"]);
  assert.deepEqual(await readSample(browser, opts, { onLogin() {} }),
    { ok: false, failedStage: "configuration-or-browser" });
});

test("选库分段探针收到头和中止分开；不输出请求体、URL、Ray ID 或无响应时的虚构耗时", async () => {
  const { watchHops } = await import("./workspace-hops.mjs");
  const events = new EventEmitter(), rows = [];
  const tracker = watchHops(events, r => rows.push(r));
  function start(id, path) {
    events.emit("Network.requestWillBeSent", { requestId: id, wallTime: 10, timestamp: 10, request: {
      method: "POST", url: "https://l.maplayer.top" + path, postData: "NOT-PUBLIC", headers: { authorization: "NOT-PUBLIC" },
    } });
  }
  start("never-publish", "/api/session/startup-workspace");
  events.emit("Network.responseReceived", { requestId: "never-publish", timestamp: 11, response: { status: 200,
    headers: { "Set-Cookie": "NOT-PUBLIC", "cf-ray": "NOT-PUBLIC-SEA", "server-timing": "origin;dur=500.9, edge_upstream;dur=610" },
    timing: { connectStart: 0, connectEnd: 29, sslStart: 4, sslEnd: 29, sendEnd: 40, receiveHeadersStart: 975 },
  } });
  events.emit("Network.loadingFinished", { requestId: "never-publish", timestamp: 11.1 });
  start("other", "/api/session/startup-workspace");
  events.emit("Network.loadingFailed", { requestId: "other", timestamp: 25, canceled: true, errorText: "NOT-PUBLIC" });
  start("no", "/api/private/path?NOT-PUBLIC");
  assert.equal(tracker.completed(), 2); assert.equal(tracker.pending(), 0);
  assert.equal(rows[0].edgeColo, "SEA"); assert.equal(rows[0].originHandlerMs, 500.9);
  assert.equal(rows[0].edgeUpstreamHeadersMs, 610); assert.equal(rows[0].sendToFirstByteMs, 935);
  assert.equal(rows[1].elapsedMs, 15000); assert.equal(rows[1].edgeColo, null);
  assert.equal(rows[1].originHandlerMs, null); assert.equal(rows[1].observation, "browser_cancelled");
  assert.doesNotMatch(JSON.stringify(rows), /NOT-PUBLIC|never-publish|https:/u);
});

test("浏览器 Resource Timing 缺失、跨页、双匹配、复用形态与真正慢建连分开", async()=>{
  const { browserResourceHops } = await import("./workspace-hops.mjs");
  const row={route:"startup",utc:"2026-12-18T00:00:01.000Z"};
  const entry={initiatorType:"fetch",name:"https://l.maplayer.top/api/session/startup-workspace",startTime:1000,connectStart:1100,connectEnd:2300,requestStart:2600};
  const page=(entries,origin="https://l.maplayer.top")=>({evaluate:async(fn,arg)=>{const {runInNewContext}=await import("node:vm");return JSON.parse(JSON.stringify(runInNewContext("("+fn.toString()+")(input)",{input:arg,location:{origin},performance:{timeOrigin:Date.parse("2026-12-18"),getEntriesByName:()=>entries}})));}});
  let x=await browserResourceHops(page([entry]),row); assert.equal(x.resourceConnectMs,1200); assert.equal(x.requestStartAfterResourceMs,1600);
  x=await browserResourceHops(page([{...entry,connectEnd:1100}]),row); assert.equal(x.connectionEvidence,"zero_or_reused");
  x=await browserResourceHops(page([{...entry,connectStart:0,connectEnd:0,requestStart:0}]),row); assert.equal(x.resourceConnectMs,null); assert.equal(x.requestStartAfterResourceMs,null);
  assert.equal((await browserResourceHops(page([entry,entry]),row)).resourceMatch,"ambiguous");
  assert.equal((await browserResourceHops(page([]),row)).resourceMatch,"missing");
  assert.equal((await browserResourceHops(page([entry],"https://else.invalid"),row)).resourceMatch,"missing");
});
