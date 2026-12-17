import assert from "node:assert/strict";
import test from "node:test";
import { APP_ORIGIN, STATUS_ORIGIN, PAGE_ROUTES, checkRoutes } from "./pages-route-contract.mjs";
import { createCloudflare, getRuntime, guardRelease } from "./pages-release-guard.mjs";

const savedDeployment = { id: "a0000000-0000-0000-0000-000000000000", sha: "a".repeat(40), deploymentId: "100-1" };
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
  const calls = [], trace = [], decisions = [], reports = [];
  const previous = options.sameContentRedeploy ? { ...savedDeployment, sha: candidate.sha } : savedDeployment;
  let active = previous, gate = "baseline", liveClaimReads = 0, liveRead = 0;
  let aliasReads = 0, liveVersions = 0, recoveryVersions = 0, liveCanon = 0, recoveryCanon = 0;
  const valueOrDefault = (fn, ix, value) => fn ? fn(ix, value) : value;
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
      const canonical = gate === "live" ? valueOrDefault(options.liveCanonical, liveCanon++, active)
        : gate === "rollback" ? valueOrDefault(options.rollbackCanonical, recoveryCanon++, active) : active;
      if (!canonical) throw new Error("simulated API failure");
      return json({
        success: true,
        result: {
          latest_deployment: { id: intervening.id, environment: "preview" },
          canonical_deployment: {
            id: canonical.id, url: alias(canonical), environment: "production",
            deployment_trigger: { metadata: { commit_hash: canonical.sha } },
          },
        },
      });
    }
    assert.equal("Authorization" in init.headers, false);
    const published = [previous, candidate, intervening].find(p => alias(p) === url.origin);
    if (published) return json(published === candidate
      ? valueOrDefault(options.candidateAlias, aliasReads++, published) : published);
    if (url.pathname === "/runtime-version.json") {
      if (options.badBaselineRuntime && gate === "baseline") return json({});
      if (options.noRollbackReadback && gate === "rollback") return json(candidate);
      if (options.liveVersionUnavailable && gate === "live") throw new Error("simulated timeout");
      const formal = gate === "live" ? valueOrDefault(options.liveFormal, liveVersions++, active)
        : gate === "rollback" ? valueOrDefault(options.rollbackFormal, recoveryVersions++, active) : active;
      return json(formal);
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
    calls, trace, decisions, reports,
    liveReads: () => liveRead,
    exec: () => guardRelease({
      cf,
      runtime: (origin, deadline) => getRuntime(origin, fetchImpl, deadline),
      probe: (claimsMode, status, deadline) => checkRoutes({
        app: APP_ORIGIN, status: status ? STATUS_ORIGIN : undefined, claimsMode, fetchImpl, deadline,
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
      windowSignal: options.windowSignal,
      observe: entry => { trace.push(entry); options.onObserve?.(entry); },
      verdict: entry => { decisions.push(entry); },
      report: (phase, rows) => { reports.push({ phase, rows }); },
    }),
  };
}

test("production routes are checked for the exact new attempt after healthy baseline", async () => {
  const f = fixture();
  assert.equal(await f.exec(), "verified");
  assert.deepEqual(f.calls, ["saved_previous", "publish"]);
  assert.equal(f.liveReads(), 4);
  assert.deepEqual(f.reports[0].rows.map(row => [row.id, row.status]), PAGE_ROUTES.map(route => [route.id, 200]));
  assert.deepEqual(f.decisions, [{ step: "live_routes", source: "documents", version: "new" }]);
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
  for (const [option, expected] of [
    ["rollbackRejected", "rollback_unverified"], ["noRollbackReadback", "rollback_propagation_timeout"],
  ]) {
    const f = fixture({ badCandidate: true, [option]: true });
    assert.equal(await f.exec(), expected, option);
    assert.deepEqual(f.calls, ["saved_previous", "publish", "rollback"]);
  }
});
const sequence = (...rows) => (n, fallback) => n < rows.length ? rows[n] : fallback;
const oldSeen = (f, step, source) => f.trace.some(entry => entry.step === step
  && entry.source === source && entry.version === "old");

test("historical line 125: wait on old at the fixed alias, despite canonical and formal being new", async () => {
  // Same SHA as the new version, but old attempt. Different SHA isn't required.
  const fixedAlias = fixture({
    sameContentRedeploy: true, candidateAlias: sequence({ ...savedDeployment, sha: candidate.sha }, candidate),
  });
  assert.equal(await fixedAlias.exec(), "verified");
  assert.ok(oldSeen(fixedAlias, "publish_identity", "alias"));
  assert.deepEqual(fixedAlias.calls, ["saved_previous", "publish"]);
  assert.equal(await fixture({ candidateAlias: sequence(savedDeployment, candidate) }).exec(), "verified");
});

test("historical line 139: old edge before the route check is propagation, not supersession", async () => {
  const f = fixture({ liveFormal: sequence(candidate, savedDeployment, candidate, candidate) });
  assert.equal(await f.exec(), "verified");
  assert.ok(oldSeen(f, "before_routes", "formal"));
  assert.equal(f.liveReads(), 4, "only one route sample; old-before never probes");
  assert.deepEqual(f.calls, ["saved_previous", "publish"]);
});

test("historical line 146: old edge after a route check discards that sample", async () => {
  const f = fixture({ liveFormal: sequence(candidate, candidate, savedDeployment, candidate, candidate) });
  assert.equal(await f.exec(), "verified");
  assert.ok(oldSeen(f, "after_routes", "formal"));
  assert.equal(f.liveReads(), 8, "two route samples were attempted");
  assert.equal(f.reports.length, 1, "only the new-to-new bracket certifies a sample");
  assert.deepEqual(f.calls, ["saved_previous", "publish"]);
});

test("old canonical/formal while publishing can both catch up to the new exact attempt", async () => {
  const f = fixture({
    liveCanonical: sequence(savedDeployment, candidate, candidate),
    liveFormal: sequence(savedDeployment, candidate, candidate, candidate),
  });
  assert.equal(await f.exec(), "verified");
  assert.ok(oldSeen(f, "publish_identity", "canonical"));
  assert.ok(oldSeen(f, "publish_identity", "formal"));
});

test("continued old/new alternation is a bounded propagation timeout; never roll back", async () => {
  const elapsed = new AbortController();
  let discarded = 0, budget;
  const f = fixture({
    badCandidate: true,
    liveFormal: n => n === 0 || n % 2 === 1 ? candidate : savedDeployment,
    windowSignal: ms => { budget = ms; return elapsed.signal; },
    onObserve: entry => {
      if (entry.step === "after_routes" && entry.version === "old" && ++discarded === 3) elapsed.abort();
    },
  });
  assert.equal(await f.exec(), "propagation_timeout");
  assert.equal(budget, 90_000);
  assert.equal(discarded, 3);
  assert.deepEqual(f.decisions, [{ step: "after_routes", source: "formal", version: "old" }]);
  assert.deepEqual(f.calls, ["saved_previous", "publish"]);
  assert.equal(f.reports.length, 0, "not even the bad documents are counted without a stable bracket");
});

test("old fixed alias that never catches up is a bounded timeout; never run route probes", async () => {
  const f = fixture({ candidateAlias: () => savedDeployment, badCandidate: true });
  assert.equal(await f.exec(), "propagation_timeout");
  assert.deepEqual(f.decisions, [{ step: "publish_identity", source: "alias", version: "old" }]);
  assert.equal(f.liveReads(), 0);
  assert.deepEqual(f.calls, ["saved_previous", "publish"]);
});

test("a third runtime attempt is superseded even with the same SHA; unreadable and stale aren't third", async () => {
  for (const [liveFormal, outcome, step, version] of [
    [sequence(candidate, intervening), "superseded", "before_routes", "third_party"],
    [sequence(candidate, candidate, intervening), "superseded", "after_routes", "third_party"],
    [sequence(candidate, candidate, null, candidate, candidate), "verified", "live_routes", "new"],
  ]) {
    const f = fixture({ liveFormal });
    assert.equal(await f.exec(), outcome, step);
    assert.equal(f.decisions[0].step, step);
    assert.equal(f.decisions[0].version, version);
    assert.deepEqual(f.calls, ["saved_previous", "publish"]);
  }
});

test("canonical ID change vetoes green route samples or a later mutation even when public runtime is new", async () => {
  for (const [replacement, canonicalN, decisionStep] of [
    [intervening, 1, "after_routes"],
    [savedDeployment, 1, "after_routes"],
    [intervening, 3, "before_rollback"],
  ]) {
    const f = fixture({
      badCandidate: decisionStep === "before_rollback",
      liveFormal: () => candidate,
      liveCanonical: n => n >= canonicalN ? replacement : candidate,
    });
    assert.equal(await f.exec(), "superseded");
    assert.deepEqual(f.decisions, [{
      step: decisionStep, source: "canonical", version: replacement === intervening ? "third_party" : "old",
    }]);
    assert.deepEqual(f.calls, ["saved_previous", "publish"]);
  }
});

test("old edge before rollback invalidates the two regression votes instead of sending a mutation", async () => {
  const f = fixture({
    badCandidate: true,
    // 0 discovery; 1..4 two valid bad brackets; 5 rollback precheck;
    // 6..7 only one valid bad bracket; then old until the horizon.
    liveFormal: n => (n === 5 || n > 7) ? savedDeployment : candidate,
  });
  assert.equal(await f.exec(), "propagation_timeout");
  assert.ok(oldSeen(f, "before_rollback", "formal"));
  assert.deepEqual(f.calls, ["saved_previous", "publish"]);
});

test("recovery discards a saved-old→failed-new bracket, then verifies saved ID and routes; one POST", async () => {
  const f = fixture({
    badCandidate: true, rollbackFormal: sequence(candidate, savedDeployment, candidate, savedDeployment, savedDeployment),
  });
  assert.equal(await f.exec(), "rolled_back_verified");
  assert.ok(f.trace.some(entry => entry.step === "after_recovery_routes" && entry.version === "new"));
  assert.equal(f.reports.filter(entry => entry.phase === "rollback").length, 1);
  assert.deepEqual(f.reports.at(-1).rows.map(row => row.id), PAGE_ROUTES.filter(route => route.site === "app").map(route => route.id));
  assert.deepEqual(f.calls, ["saved_previous", "publish", "rollback"]);
});

test("green old documents cannot falsely prove recovery when canonical moves or runtime presents a third attempt", async () => {
  for (const [options, source, version] of [
    [{ rollbackCanonical: sequence(savedDeployment, intervening) }, "canonical", "third_party"],
    [{ rollbackCanonical: sequence(savedDeployment, candidate) }, "canonical", "new"],
    [{ rollbackFormal: sequence(savedDeployment, intervening) }, "formal", "third_party"],
  ]) {
    const f = fixture({ badCandidate: true, ...options });
    assert.equal(await f.exec(), "superseded", source);
    assert.deepEqual(f.decisions, [{ step: "after_recovery_routes", source, version }]);
    assert.equal(f.reports.filter(entry => entry.phase === "rollback").length, 0);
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
