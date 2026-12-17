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
