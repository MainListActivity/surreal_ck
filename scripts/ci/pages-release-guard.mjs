import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { APP_ORIGIN, STATUS_ORIGIN, checkRoutes, logRoutes, textWithin } from "./pages-route-contract.mjs";

const PROJECT = "surreal-ck-app";
const providers = "https://api.cloudflare.com/client/v4";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const sha = /^[a-f0-9]{40}$/u;
const rolloutId = /^[1-9][0-9]{0,19}-[1-9][0-9]{0,5}$/u;
const propagationMs = 90_000;
const recoveryMs = 90_000;
const pollMs = 2_500;
const maxPolls = 40;
const maxRouteSamples = 4;

const timed = (limit, deadline) => deadline
  ? AbortSignal.any([deadline, AbortSignal.timeout(limit)]) : AbortSignal.timeout(limit);

export const OUTCOMES = Object.freeze([
  "baseline_unverified", "publish_unconfirmed", "propagation_timeout", "superseded", "probe_unavailable",
  "status_unconfirmed", "rolled_back_verified", "rollback_propagation_timeout", "rollback_unverified", "guard_error",
]);

export function createCloudflare({ account, token, project, fetchImpl = fetch }) {
  if (!/^[0-9a-f]{32}$/u.test(account ?? "") || !token || project !== PROJECT) {
    throw new Error("Pages guard configuration unavailable");
  }
  const url = providers + "/accounts/" + account + "/pages/projects/" + project;
  async function request(path, method, deadline) {
    const response = await fetchImpl(url + path, {
      method, redirect: "error", cache: "no-store",
      signal: timed(8_000, deadline),
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
    });
    // Never print provider payloads or include the provider response in a receipt.
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Pages provider request rejected");
    }
    const body = JSON.parse(await textWithin(response, 256 * 1024));
    if (!body?.success) throw new Error("Pages provider did not acknowledge");
    return body.result;
  }
  return {
    async canonical(deadline) {
      const config = await request("", "GET", deadline);
      const current = config?.canonical_deployment;
      const id = current?.id;
      const commit = current?.deployment_trigger?.metadata?.commit_hash;
      if (!uuid.test(id ?? "") || !sha.test(commit ?? "") || current.environment !== "production") {
        throw new Error("Production Pages identity unavailable");
      }
      const alias = "https://" + id.slice(0, 8) + "." + PROJECT + ".pages.dev";
      if (current.url !== alias) throw new Error("Immutable Pages alias unavailable");
      return { id, sha: commit, alias };
    },
    async rollback(id, deadline) {
      if (!uuid.test(id)) throw new Error("Invalid previous production Pages identity");
      await request("/deployments/" + id + "/rollback", "POST", deadline);
    },
  };
}

export async function getRuntime(origin, fetchImpl = fetch, deadline) {
  const response = await fetchImpl(new URL("/runtime-version.json", origin), {
    redirect: "manual", cache: "no-store", signal: timed(7_000, deadline),
    headers: { Accept: "application/json", "Cache-Control": "no-cache", "User-Agent": "sck-pages-release SckSynth/1" },
  });
  if (response.status !== 200 || response.headers.has("location")) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const version = JSON.parse(await textWithin(response, 4096));
  return sha.test(version?.sha ?? "") && rolloutId.test(version?.deploymentId ?? "") ? version : null;
}

const validVersion = version => sha.test(version?.sha ?? "") && rolloutId.test(version?.deploymentId ?? "");
const isSameVersion = (actual, expected) =>
  actual?.sha === expected.sha && actual.deploymentId === expected.deploymentId;
const runtimeKind = (actual, release, previous) => !validVersion(actual) ? "unknown"
  : isSameVersion(actual, release) ? "new"
  : isSameVersion(actual, previous) ? "old" : "third_party";
const sameDeployment = (actual, expected) => actual?.id === expected.id && actual.sha === expected.sha;
const canonicalKind = (actual, candidate, previous) => !actual ? "unknown"
  : sameDeployment(actual, previous) ? "old"
  : sameDeployment(actual, candidate) ? "new" : "third_party";
const isGreen = rows => rows.length > 0 && rows.every(row => row.kind === "ok");
const appRows = rows => rows.filter(row => row.site === "app");
const regressionKeys = rows => appRows(rows).filter(row => row.kind === "regression")
  .map(r => [r.id, r.reason, r.status].join(":"));
const claimSurface = rows => {
  const [first, second] = rows.filter(row => row.id === "claims" || row.id === "claims-trailing-lang");
  return first?.surface && first.surface === second?.surface ? first.surface : null;
};
async function observed(fn) {
  try { return await fn(); } catch { return null; }
}

export async function guardRelease({
  cf, runtime, probe, save, publish, release,
  sleep = delay, windowSignal = AbortSignal.timeout, report = logRoutes, observe = () => {}, verdict = () => {},
}) {
  // Only emit fixed step/source/class combinations. Never log version headers,
  // URLs, the Cloudflare API payload, or claim documents.
  const seen = (step, source, version) => {
    const entry = { step, source, version };
    observe(entry);
    return entry;
  };
  const stop = (outcome, entry) => {
    verdict(entry);
    return outcome;
  };
  async function poll(n, deadline) {
    if (n > 0 && !deadline.aborted) {
      await sleep(pollMs, undefined, { signal: deadline }).catch(() => undefined);
    }
    return !deadline.aborted;
  }
  const canon = deadline => observed(() => cf.canonical(deadline));
  const read = (origin, deadline) => observed(() => runtime(origin, deadline));
  const routes = (mode, status, deadline) => observed(() => probe(mode, status, deadline));
  if (!validVersion(release)) {
    return stop("guard_error", seen("validate_release", "configuration", "unknown"));
  }

  // Bind a healthy formal-domain release to an immutable deployment before
  // uploading. The old SPA still qualifies as a successful recovery target.
  let previous;
  let last = { step: "baseline", source: "canonical", version: "unknown" };
  for (let n = 0; n < 3 && !previous; n++) {
    if (n > 0) await sleep(n * 1200);
    const prod = await canon();
    if (!prod) { last = seen("baseline", "canonical", "unknown"); continue; }
    const [alias, formal, rows] = await Promise.all([
      read(prod.alias), read(APP_ORIGIN), routes("compatible", false),
    ]);
    const validAlias = validVersion(alias) && alias.sha === prod.sha;
    if (!validAlias) {
      last = seen("baseline", "alias", validVersion(alias) ? "third_party" : "unknown");
      continue;
    }
    const matchesBaseline = isSameVersion(formal, alias);
    last = seen("baseline", "formal", matchesBaseline ? "old" : validVersion(formal) ? "third_party" : "unknown");
    if (!matchesBaseline) continue;
    last = seen("baseline_routes", "documents", "old");
    if (!rows || !isGreen(rows)) continue;
    const mode = claimSurface(rows);
    if (mode) previous = { ...prod, version: alias, claimsMode: mode };
  }
  if (!previous) return stop("baseline_unverified", last);
  // The saved receipt is runner-local, not uploaded or printed.
  await save(previous);
  const beforeUpload = await canon();
  last = seen("before_upload", "canonical", !beforeUpload ? "unknown"
    : sameDeployment(beforeUpload, previous) ? "old" : "third_party");
  if (last.version === "unknown") return stop("baseline_unverified", last);
  if (last.version === "third_party") return stop("superseded", last);

  const didPublish = await observed(publish);
  // The old canonical ID is normal until a candidate appears. From then on
  // pin that exact ID; a new attempt with the same SHA isn't this upload.
  const liveWindow = windowSignal(propagationMs);
  let candidate, ready = false, lastOld = null;
  const watchRuntime = async (step, source, origin, deadline) => {
    const value = await read(origin, deadline);
    return seen(step, source, runtimeKind(value, release, previous.version));
  };
  const watchCanonical = async (step, deadline) => {
    const value = await canon(deadline);
    return seen(step, "canonical", canonicalKind(value, candidate, previous));
  };
  for (let n = 0; n < maxPolls && await poll(n, liveWindow); n++) {
    const prod = await canon(liveWindow);
    if (!prod || (!candidate && sameDeployment(prod, previous))) {
      last = seen("publish_identity", "canonical", prod ? "old" : "unknown");
      if (last.version === "old") lastOld = last;
      continue;
    }
    if (prod.sha !== release.sha || (candidate && !sameDeployment(prod, candidate))) {
      return stop("superseded", seen("publish_identity", "canonical",
        sameDeployment(prod, previous) ? "old" : "third_party"));
    }
    candidate ??= prod;
    seen("publish_identity", "canonical", "new");
    const [alias, formal] = await Promise.all([
      watchRuntime("publish_identity", "alias", candidate.alias, liveWindow),
      watchRuntime("publish_identity", "formal", APP_ORIGIN, liveWindow),
    ]);
    const third = [alias, formal].find(entry => entry.version === "third_party");
    if (third) return stop("superseded", third);
    const pending = [alias, formal].find(entry => entry.version === "old");
    if (pending) lastOld = pending;
    last = [alias, formal].find(entry => entry.version !== "new") ?? formal;
    if (alias.version === "new" && formal.version === "new" && !liveWindow.aborted) {
      ready = true;
      break;
    }
  }
  if (!ready) return lastOld ? stop("propagation_timeout", lastOld) : stop("publish_unconfirmed", last);

  lastOld = null;
  const prevKeys = new Set();
  let canRollback = false;
  let appIsGreen = false;
  let mutationCheckUnavailable = false;
  let receivedSamples = 0;
  // Require the exact new runtime on both sides of every route sample and the
  // pinned canonical deployment at the end. Old/unknown samples cast no vote.
  for (let n = 0; n < maxPolls && receivedSamples < maxRouteSamples && await poll(n, liveWindow); n++) {
    const before = await watchRuntime("before_routes", "formal", APP_ORIGIN, liveWindow);
    if (before.version === "third_party") return stop("superseded", before);
    if (before.version !== "new") {
      const owner = await watchCanonical("before_routes", liveWindow);
      if (owner.version === "third_party" || owner.version === "old") return stop("superseded", owner);
      last = before;
      if (before.version === "old") lastOld = before;
      prevKeys.clear();
      continue;
    }

    const rows = await routes("claims", true, liveWindow);
    const [owner, after] = await Promise.all([
      watchCanonical("after_routes", liveWindow),
      watchRuntime("after_routes", "formal", APP_ORIGIN, liveWindow),
    ]);
    if (owner.version === "third_party" || owner.version === "old") return stop("superseded", owner);
    if (after.version === "third_party") return stop("superseded", after);
    last = owner.version === "unknown" ? owner : after;
    if (after.version === "old") lastOld = after;
    if (owner.version !== "new" || after.version !== "new" || !rows || liveWindow.aborted) {
      if (owner.version === "unknown" && prevKeys.size > 0) mutationCheckUnavailable = true;
      prevKeys.clear();
      continue;
    }

    lastOld = null;
    mutationCheckUnavailable = false;
    receivedSamples++;
    report("live", rows);
    last = seen("live_routes", "documents", "new");
    appIsGreen = isGreen(appRows(rows));
    if (isGreen(rows)) return didPublish ? stop("verified", last)
      : stop("publish_unconfirmed", seen("publish_receipt", "wrangler", "unknown"));
    const keys = regressionKeys(rows);
    const confirmed = keys.some(key => prevKeys.has(key));
    prevKeys.clear();
    keys.forEach(key => prevKeys.add(key));
    if (!confirmed) continue;

    // There is no CAS in the rollback API. The production-release queue and
    // these readbacks are the ownership guard. Discard stale votes, not time.
    const [actual, formal] = await Promise.all([
      watchCanonical("before_rollback", liveWindow),
      watchRuntime("before_rollback", "formal", APP_ORIGIN, liveWindow),
    ]);
    if (actual.version === "third_party" || actual.version === "old") return stop("superseded", actual);
    if (formal.version === "third_party") return stop("superseded", formal);
    if (formal.version === "old") lastOld = formal;
    if (actual.version !== "new" || formal.version !== "new" || liveWindow.aborted) {
      mutationCheckUnavailable = true;
      last = actual.version === "unknown" ? actual : formal;
      prevKeys.clear();
      continue;
    }
    last = formal;
    canRollback = true;
    break;
  }
  if (!canRollback || liveWindow.aborted) {
    if (lastOld) return stop("propagation_timeout", lastOld);
    if (mutationCheckUnavailable || canRollback) return stop("rollback_unverified", last);
    // The independent status project cannot trigger an application rollback.
    return stop(appIsGreen ? "status_unconfirmed" : "probe_unavailable", last);
  }

  // Send the mutation once. A lost response does not warrant a second POST.
  // While recovering, "old" still names the saved version, now desired. The
  // formal domain may serve the failed "new" edge again without a new deploy.
  const recoveryWindow = windowSignal(recoveryMs);
  await observed(() => cf.rollback(previous.id, recoveryWindow));
  let restoredCanonical = false, lastNew = null, recoverySamples = 0;
  for (let n = 0; n < maxPolls && recoverySamples < maxRouteSamples && await poll(n, recoveryWindow); n++) {
    const [current, now] = await Promise.all([
      watchCanonical("before_recovery_routes", recoveryWindow),
      watchRuntime("before_recovery_routes", "formal", APP_ORIGIN, recoveryWindow),
    ]);
    if (current.version === "third_party" || (restoredCanonical && current.version === "new")) {
      return stop("superseded", current);
    }
    if (now.version === "third_party") return stop("superseded", now);
    if (current.version === "old") {
      restoredCanonical = true;
      if (now.version === "new") lastNew = now;
    }
    last = current.version === "old" ? now : current;
    if (current.version !== "old" || now.version !== "old") continue;

    const rows = await routes(previous.claimsMode, false, recoveryWindow);
    const [final, ending] = await Promise.all([
      watchCanonical("after_recovery_routes", recoveryWindow),
      watchRuntime("after_recovery_routes", "formal", APP_ORIGIN, recoveryWindow),
    ]);
    if (final.version === "third_party" || final.version === "new") return stop("superseded", final);
    if (ending.version === "third_party") return stop("superseded", ending);
    if (ending.version === "new") lastNew = ending;
    last = final.version === "unknown" ? final : ending;
    if (final.version !== "old" || ending.version !== "old" || !rows || recoveryWindow.aborted) continue;
    recoverySamples++;
    lastNew = null;
    report("rollback", rows);
    last = seen("recovery_routes", "documents", "old");
    if (isGreen(rows)) return stop("rolled_back_verified", last);
  }
  return lastNew ? stop("rollback_propagation_timeout", lastNew) : stop("rollback_unverified", last);
}

async function main() {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, WEB_PAGES_PROJECT: project,
    RELEASE_SHA: commit, EXPECTED_DEPLOYMENT_ID: deploymentId, RUNNER_TEMP: scratch } = process.env;
  let outcome = "guard_error";
  let final = { step: "guard", source: "configuration", version: "unknown" };
  try {
    if (!scratch) throw new Error("Missing release runner receipt storage");
    outcome = await guardRelease({
      cf: createCloudflare({ account, token, project }),
      runtime: (origin, deadline) => getRuntime(origin, fetch, deadline),
      probe: (claimsMode, withStatus, deadline) => checkRoutes({
        app: APP_ORIGIN, status: withStatus ? STATUS_ORIGIN : null, claimsMode, deadline,
      }),
      observe: ({ step, source, version }) =>
        console.log("pages_guard step=" + step + " source=" + source + " observed_version=" + version),
      verdict: entry => { final = entry; },
      save: previous => writeFileSync(join(scratch, "app-pages-previous.json"),
        JSON.stringify(previous) + "\n", { mode: 0o600 }),
      publish: () => spawnSync("timeout", ["--kill-after=10s", "5m", "bash",
        "scripts/ci/wrangler-production.sh", "pages", "deploy", "web/dist",
        "--project-name", project, "--branch", "main", "--commit-hash", commit, "--commit-dirty=false"],
      { stdio: "ignore", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } }).status === 0,
      release: { sha: commit, deploymentId },
    });
  } catch { /* fixed-category receipt; no credentials, provider response or URLs */ }
  console.log("stage=app_pages_route_guard outcome=" + outcome + " step=" + final.step
    + " source=" + final.source + " observed_version=" + final.version);
  if (outcome !== "verified") {
    if (scratch && sha.test(commit ?? "") && rolloutId.test(deploymentId ?? "")) {
      const [run, attempt] = deploymentId.split("-");
      writeFileSync(join(scratch, "app-pages-guard.json"),
        JSON.stringify({ run, attempt, sha: commit, outcome, ...final }) + "\n", { mode: 0o600 });
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
