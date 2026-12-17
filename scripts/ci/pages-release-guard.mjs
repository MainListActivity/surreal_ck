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

export const OUTCOMES = Object.freeze([
  "baseline_unverified", "publish_unconfirmed", "superseded", "probe_unavailable",
  "status_unconfirmed", "rolled_back_verified", "rollback_unverified", "guard_error",
]);

export function createCloudflare({ account, token, project, fetchImpl = fetch }) {
  if (!/^[0-9a-f]{32}$/u.test(account ?? "") || !token || project !== PROJECT) {
    throw new Error("Pages guard configuration unavailable");
  }
  const url = providers + "/accounts/" + account + "/pages/projects/" + project;
  async function request(path, method) {
    const response = await fetchImpl(url + path, {
      method, redirect: "error", cache: "no-store",
      signal: AbortSignal.timeout(8_000),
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
    async canonical() {
      const config = await request("", "GET");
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
    async rollback(id) {
      if (!uuid.test(id)) throw new Error("Invalid previous production Pages identity");
      await request("/deployments/" + id + "/rollback", "POST");
    },
  };
}

export async function getRuntime(origin, fetchImpl = fetch) {
  const response = await fetchImpl(new URL("/runtime-version.json", origin), {
    redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(7_000),
    headers: { Accept: "application/json", "Cache-Control": "no-cache", "User-Agent": "sck-pages-release SckSynth/1" },
  });
  if (response.status !== 200 || response.headers.has("location")) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const version = JSON.parse(await textWithin(response, 4096));
  return sha.test(version?.sha ?? "") && rolloutId.test(version?.deploymentId ?? "") ? version : null;
}

const isSameVersion = (observed, expected) =>
  observed?.sha === expected.sha && observed.deploymentId === expected.deploymentId;
const isGreen = rows => rows.length > 0 && rows.every(row => row.kind === "ok");
const appRows = rows => rows.filter(row => row.site === "app");
const statusRows = rows => rows.filter(row => row.site === "status");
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
  sleep = delay, report = logRoutes,
}) {
  if (!sha.test(release?.sha ?? "") || !rolloutId.test(release?.deploymentId ?? "")) return "guard_error";

  // Bind an actually healthy formal-domain release to an immutable deployment
  // before upload. The old SPA still qualifies as a successful recovery target.
  let previous;
  for (let n = 0; n < 3 && !previous; n++) {
    if (n > 0) await sleep(n * 1200);
    const prod = await observed(cf.canonical);
    if (!prod) continue;
    const [alias, formal, rows] = await Promise.all([
      observed(() => runtime(prod.alias)), observed(() => runtime(APP_ORIGIN)),
      observed(() => probe("compatible", false)),
    ]);
    if (alias?.sha !== prod.sha || !isSameVersion(formal, alias) || !rows || !isGreen(rows)) continue;
    const mode = claimSurface(rows);
    if (mode) previous = { ...prod, version: alias, claimsMode: mode };
  }
  if (!previous) return "baseline_unverified";
  // The saved receipt is runner-local (0600), not uploaded or printed.
  await save(previous);
  const beforeUpload = await observed(cf.canonical);
  if (!beforeUpload) return "baseline_unverified";
  if (beforeUpload.id !== previous.id) return "superseded";

  const didPublish = await observed(publish);
  // Check publication identity even if upload returned an uncertain receipt.
  let candidate;
  for (let n = 0; n < 7 && !candidate; n++) {
    if (n > 0) await sleep(2500);
    const prod = await observed(cf.canonical);
    if (!prod || prod.id === previous.id) continue;
    if (prod.sha !== release.sha) return "superseded";
    const [alias, formal] = await Promise.all([
      observed(() => runtime(prod.alias)), observed(() => runtime(APP_ORIGIN)),
    ]);
    if (alias && !isSameVersion(alias, release)) return "superseded";
    if (isSameVersion(alias, release) && isSameVersion(formal, release)) candidate = prod;
  }
  if (!candidate) return "publish_unconfirmed";

  // The contract is tied to this attempt, not just SHA. Version proof brackets
  // every formal-domain sample. Require the same concrete app regression twice.
  const prevKeys = new Set();
  let confirmed = false;
  let appIsGreen = false;
  for (let n = 0; n < 4 && !confirmed; n++) {
    if (n > 0) await sleep(n * 1200);
    const before = await observed(() => runtime(APP_ORIGIN));
    if (!isSameVersion(before, release)) {
      if (before) return "superseded";
      prevKeys.clear();
      continue;
    }
    const rows = await observed(() => probe("claims", true));
    const after = await observed(() => runtime(APP_ORIGIN));
    if (!isSameVersion(after, release)) {
      if (after) return "superseded";
      prevKeys.clear();
      continue;
    }
    if (!rows) { prevKeys.clear(); continue; }
    report("live", rows);
    appIsGreen = isGreen(appRows(rows));
    if (isGreen(rows)) return didPublish ? "verified" : "publish_unconfirmed";
    const keys = regressionKeys(rows);
    confirmed = keys.some(key => prevKeys.has(key));
    prevKeys.clear();
    keys.forEach(key => prevKeys.add(key));
  }
  // The independent status project is checked, but cannot trigger app rollback.
  if (!confirmed) return appIsGreen ? "status_unconfirmed" : "probe_unavailable";

  // The Cloudflare API has no compare-and-swap rollback. The workflow uses the
  // shared production release queue; guard against any superseding deploy we see.
  const [actual, formal] = await Promise.all([
    observed(cf.canonical), observed(() => runtime(APP_ORIGIN)),
  ]);
  if (!actual || !formal) return "rollback_unverified";
  if (actual.id !== candidate.id || !isSameVersion(formal, release)) return "superseded";
  // A response may be lost after applying the rollback; establish the result by
  // readback below, never by sending the mutation a second time.
  await observed(() => cf.rollback(previous.id));
  for (let n = 0; n < 7; n++) {
    if (n > 0) await sleep(2500);
    const [current, now] = await Promise.all([
      observed(cf.canonical), observed(() => runtime(APP_ORIGIN)),
    ]);
    if (!current) continue;
    if (![candidate.id, previous.id].includes(current.id)) return "superseded";
    if (current.id !== previous.id || !isSameVersion(now, previous.version)) continue;
    const rows = await observed(() => probe(previous.claimsMode, false));
    if (!rows) continue;
    const [final, lastVersion] = await Promise.all([
      observed(cf.canonical), observed(() => runtime(APP_ORIGIN)),
    ]);
    if (final && final.id !== previous.id) return "superseded";
    report("rollback", rows);
    if (final?.id === previous.id && isSameVersion(lastVersion, previous.version) && isGreen(rows)) {
      return "rolled_back_verified";
    }
  }
  return "rollback_unverified";
}

async function main() {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, WEB_PAGES_PROJECT: project,
    RELEASE_SHA: commit, EXPECTED_DEPLOYMENT_ID: deploymentId, RUNNER_TEMP: scratch } = process.env;
  let outcome = "guard_error";
  try {
    if (!scratch) throw new Error("Missing release runner receipt storage");
    outcome = await guardRelease({
      cf: createCloudflare({ account, token, project }),
      runtime: getRuntime,
      probe: (claimsMode, withStatus) => checkRoutes({
        app: APP_ORIGIN, status: withStatus ? STATUS_ORIGIN : null, claimsMode,
      }),
      save: previous => writeFileSync(join(scratch, "app-pages-previous.json"),
        JSON.stringify(previous) + "\n", { mode: 0o600 }),
      publish: () => spawnSync("timeout", ["--kill-after=10s", "5m", "bash",
        "scripts/ci/wrangler-production.sh", "pages", "deploy", "web/dist",
        "--project-name", project, "--branch", "main", "--commit-hash", commit, "--commit-dirty=false"],
      { stdio: "ignore", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } }).status === 0,
      release: { sha: commit, deploymentId },
    });
  } catch { /* fixed-category receipt; no credentials, provider response or URLs */ }
  console.log("stage=app_pages_route_guard outcome=" + outcome);
  if (outcome !== "verified") {
    if (scratch && sha.test(commit ?? "") && rolloutId.test(deploymentId ?? "")) {
      const [run, attempt] = deploymentId.split("-");
      writeFileSync(join(scratch, "app-pages-guard.json"),
        JSON.stringify({ run, attempt, sha: commit, outcome }) + "\n", { mode: 0o600 });
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
