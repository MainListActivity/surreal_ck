import { env } from "../env";
import { createServerSurreal, closeSurrealBounded } from "./surreal-close";
import {
  checkWorkspaceFrontendReadiness, waitForWorkspaceFrontendReadiness, createFrontendReadinessReceipt, createWorkspaceFrontendReadinessSource,
} from "./workspace-frontend-readiness";

// The deployment scripts derive these values from the certified target tree
// and the current deployment identity. No database status is a CLI input.
function parseArgs(args: string[]) {
  const values: Record<string, string> = {};
  let privatePaused = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--private-paused") {
      if (privatePaused || !process.stdout.isTTY || process.env.CI || process.env.GITHUB_ACTIONS) throw new Error("private report not available");
      privatePaused = true; continue;
    }
    if (!["--sha", "--deployment-id", "--minimum"].includes(arg) || Object.hasOwn(values, arg)) throw new Error("invalid argument");
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Error("argument value missing");
    values[arg] = value;
  }
  const sha = values["--sha"], deploymentId = values["--deployment-id"], raw = values["--minimum"];
  if (!sha || !/^[0-9a-f]{40}$/u.test(sha) || !deploymentId || !/^[1-9]\d*-[1-9]\d*$/u.test(deploymentId)
    || !raw || !/^[1-9]\d*$/u.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 119) throw new Error("invalid release identity");
  return { sha, deploymentId, minimum: Number(raw), privatePaused };
}

const readbackStartedAt = performance.now();
const timeout = setTimeout(() => {
  console.error("frontend schema readback timed out");
  process.exit(2);
}, 15 * 60 * 1000);
const db = createServerSurreal();
try {
  const args = parseArgs(process.argv.slice(2));
  await db.connect(env.SURREAL_URL, { authentication: { username: env.SURREAL_ROOT_USER, password: env.SURREAL_ROOT_PASS } });
  const source = createWorkspaceFrontendReadinessSource({ use: scope => db.use(scope), query: (sql, params) => db.query(sql, params).collect() }, env.SURREAL_NS);
  const excluded = ["_system", env.CONTENT_DATABASE];
  // The private on-host diagnostic remains a single immediate observation.
  // The protected release path may wait for normal provisioning to complete.
  const readiness = await (args.privatePaused
    ? checkWorkspaceFrontendReadiness(source, args.minimum, excluded)
    : waitForWorkspaceFrontendReadiness(source, args.minimum, excluded, { startedAt: readbackStartedAt }));
  if (args.privatePaused) {
    // Optional local operator view only. The protected deployment job never
    // requests it; public release output is the fixed aggregate receipt.
    console.log(JSON.stringify(readiness.databases.filter(row => row.paused || row.issues.length > 0)));
  } else {
    console.log(JSON.stringify(createFrontendReadinessReceipt(readiness, { sha: args.sha, deploymentId: args.deploymentId })));
  }
  process.exitCode = readiness.pass ? 0 : readiness.reserveWaitExpired ? 3 : 1;
} catch {
  // Never include raw SDK error, SQL result, connection URI or catalog names.
  console.error("frontend schema readback could not be verified");
  process.exitCode = 2;
} finally {
  clearTimeout(timeout);
  await closeSurrealBounded(db);
}
