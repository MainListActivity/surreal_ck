import assert from "node:assert/strict";
import test from "node:test";
import { APP_ORIGIN, STATUS_ORIGIN, PAGE_ROUTES, checkRoutes } from "./pages-route-contract.mjs";
import { createCloudflare, getRuntime, guardRelease } from "./pages-release-guard.mjs";

const previous = { id: "a0000000-0000-0000-0000-000000000000", sha: "a".repeat(40), deploymentId: "100-1" };
const candidate = { id: "b0000000-0000-0000-0000-000000000000", sha: "b".repeat(40), deploymentId: "101-2" };
const intervening = { id: "c0000000-0000-0000-0000-000000000000", sha: candidate.sha, deploymentId: "102-1" };
const alias = prod => "https://" + prod.id.slice(0, 8) + ".surreal-ck-app.pages.dev";
const html = {
  app: '<title>吉吉</title><script src="/assets/main-tEEEsT.js"></script><div id="app"></div>',
  claims: '<main id="claim-start"><input data-claim-identity="name"><input data-claim-identity="code"></main>',
  status: '<title>吉吉 · 服务公告 | Jiji service notices</title><h1>服务公告 <span lang="en">Service notices</span></h1>',
};
const json = obj => Response.json(obj);
const doc = text => new Response(text, { headers: { "Content-Type": "text/html; charset=utf-8" } });
const redirect = () => new Response(null, { status: 308, headers: { Location: "/claims-start" } });

function fixture(options = {}) {
  const calls = [];
  let active = previous, gate = "baseline", liveClaimReads = 0, liveRead = 0;
  const fetchImpl = async (input, init) => {
    const url = new URL(input);
    assert.notEqual(init.redirect, "follow");
    if (url.hostname === "api.cloudflare.com") {
      assert.equal(init.headers.Authorization, "Bearer fake_ci_value");
      if (init.method === "POST") {
        assert.equal(url.pathname.split("/").slice(-3).join("/"), "deployments/" + previous.id + "/rollback");
        calls.push("rollback");
        if (options.rollbackRejected) return json({ success: false });
        active = previous;
        gate = "rollback";
        if (options.lostReply) throw new Error("simulated dropped response");
        // A positive receipt alone must not be sufficient.
        return json({ success: true, result: {} });
      }
      if (options.cfUnavailable || (options.afterRegressionCfUnavailable && liveClaimReads >= 4)) {
        throw new Error("simulated provider API failure");
      }
      if (liveClaimReads >= 4 && options.supersedeBeforeRollback) active = intervening;
      return json({
        success: true,
        result: {
          latest_deployment: { id: intervening.id, environment: "preview" },
          canonical_deployment: {
            id: active.id, url: alias(active), environment: "production",
            deployment_trigger: { metadata: { commit_hash: active.sha } },
          },
        },
      });
    }
    assert.equal("Authorization" in init.headers, false);
    const published = [previous, candidate, intervening].find(p => alias(p) === url.origin);
    if (published) return json({ sha: published.sha, deploymentId: published.deploymentId });
    if (url.pathname === "/runtime-version.json") {
      if (options.badBaselineRuntime && gate === "baseline") return json({});
      if (options.noRollbackReadback && gate === "rollback") return json(candidate);
      if (options.liveVersionUnavailable && gate === "live") throw new Error("simulated timeout");
      return json(active);
    }
    if (url.origin === STATUS_ORIGIN) return options.statusOnly ? redirect() : doc(html.status);
    if (url.origin === APP_ORIGIN && url.pathname.startsWith("/claims/")) {
      if (gate === "live") {
        liveClaimReads++;
        if (options.alwaysTimeout) throw new Error("simulated timeout");
        if (options.cold502 && liveClaimReads <= 2) return new Response("down", { status: 502 });
        if (options.oneRegression && liveClaimReads <= 2) return redirect();
        if (options.badCandidate) return redirect();
        return doc(html.claims);
      }
      return options.badBaseline && gate === "baseline" ? redirect() : doc(html.app);
    }
    if (gate === "live") liveRead++;
    return doc(html.app);
  };
  const cf = createCloudflare({ account: "0".repeat(32), token: "fake_ci_value", project: "surreal-ck-app", fetchImpl });
  return {
    calls,
    liveReads: () => liveRead,
    exec: () => guardRelease({
      cf,
      runtime: origin => getRuntime(origin, fetchImpl),
      probe: (claimsMode, status) => checkRoutes({
        app: APP_ORIGIN, status: status ? STATUS_ORIGIN : undefined, claimsMode, fetchImpl,
      }),
      save: target => {
        assert.equal(target.id, previous.id);
        assert.equal(target.version.deploymentId, "100-1");
        assert.equal(target.claimsMode, "app");
        calls.push("saved_previous");
      },
      publish: () => {
        assert.deepEqual(calls, ["saved_previous"]);
        calls.push("publish");
        gate = "live"; active = options.sameShaDifferentRun ? intervening : candidate;
        if (options.uploadLostReceipt) return false;
        return true;
      },
      release: candidate,
      sleep: async () => {},
      report: () => {},
    }),
  };
}

test("production routes are checked for the exact new attempt after healthy baseline", async () => {
  const f = fixture();
  assert.equal(await f.exec(), "verified");
  assert.deepEqual(f.calls, ["saved_previous", "publish"]);
  assert.equal(f.liveReads(), 4);
});
test("same confirmed redirect twice rolls only app back to saved deployment and re-reads previous routes", async () => {
  const f = fixture({ badCandidate: true });
  assert.equal(await f.exec(), "rolled_back_verified");
  assert.deepEqual(f.calls, ["saved_previous", "publish", "rollback"]);
});
test("rollback applied but its response is lost: exactly one POST, readback verifies", async () => {
  const f = fixture({ badCandidate: true, lostReply: true });
  assert.equal(await f.exec(), "rolled_back_verified");
  assert.equal(f.calls.filter(x => x === "rollback").length, 1);
});
test("upload responded ambiguously but a bad release is positively identified and recovered", async () => {
  const f = fixture({ badCandidate: true, uploadLostReceipt: true });
  assert.equal(await f.exec(), "rolled_back_verified");
  assert.equal(f.calls.filter(x => x === "rollback").length, 1);
});
test("reject a bad or ambiguous previous release before any write", async () => {
  for (const option of ["badBaseline", "badBaselineRuntime", "cfUnavailable"]) {
    const f = fixture({ [option]: true });
    assert.equal(await f.exec(), "baseline_unverified", option);
    assert.deepEqual(f.calls, []);
  }
});
test("same SHA but different attempt, or superseding deployment: do not roll it back", async () => {
  for (const option of ["sameShaDifferentRun", "supersedeBeforeRollback"]) {
    const f = fixture({ badCandidate: true, [option]: true });
    assert.equal(await f.exec(), "superseded", option);
    assert.deepEqual(f.calls, ["saved_previous", "publish"]);
  }
});
test("status project regression is notified separately and cannot roll back app", async () => {
  const f = fixture({ statusOnly: true });
  assert.equal(await f.exec(), "status_unconfirmed");
  assert.deepEqual(f.calls, ["saved_previous", "publish"]);
});
test("provider API, formal identity, or HTTP probe unavailable: no speculative POST", async () => {
  for (const [option, expected] of [
    ["afterRegressionCfUnavailable", "rollback_unverified"],
    ["liveVersionUnavailable", "publish_unconfirmed"],
    ["alwaysTimeout", "probe_unavailable"],
  ]) {
    const f = fixture({ badCandidate: false, ...(option === "afterRegressionCfUnavailable" ? { badCandidate: true } : {}), [option]: true });
    assert.equal(await f.exec(), expected, option);
    assert.deepEqual(f.calls, ["saved_previous", "publish"]);
  }
});
test("single redirect or HTTP 502 clears on retry; not a known route regression", async () => {
  for (const option of ["oneRegression", "cold502"]) {
    const f = fixture({ [option]: true });
    assert.equal(await f.exec(), "verified", option);
    assert.deepEqual(f.calls, ["saved_previous", "publish"]);
  }
});
test("rejected rollback or successful POST without live readback cannot be reported as recovered", async () => {
  for (const option of ["rollbackRejected", "noRollbackReadback"]) {
    const f = fixture({ badCandidate: true, [option]: true });
    assert.equal(await f.exec(), "rollback_unverified", option);
    assert.deepEqual(f.calls, ["saved_previous", "publish", "rollback"]);
  }
});
test("route contract checks all paths, rejects wrong HTML, and rejects a Location even on 200", async () => {
  const count = PAGE_ROUTES.length;
  const rows = await checkRoutes({ app: APP_ORIGIN, status: STATUS_ORIGIN, fetchImpl: async (url, opts) => {
    assert.equal(opts.redirect, "manual");
    if (url.pathname.endsWith("/") && url.search === "?lang=en") {
      return new Response(html.claims, { headers: { "Content-Type": "text/html", Location: "/wrong" } });
    }
    return doc("generic SPA or proxy placeholder");
  } });
  assert.equal(rows.length, count);
  assert.equal(rows.filter(r => r.reason === "redirect").length, 1);
  assert.equal(rows.filter(r => r.reason === "wrong_document").length, count - 1);
});
test("rejects a different Pages project without an HTTP request", () => {
  assert.throws(() => createCloudflare({
    account: "0".repeat(32), token: "fake_ci_value", project: "surreal-ck-status",
    fetchImpl: () => assert.fail("unexpected CF call"),
  }));
});
