import { env } from "../env";
import { installSurrealWriteFence } from "./maintenance-fence";
import { closeSurrealBounded, createServerSurreal } from "./surreal-close";
import { reconcileWorkbookRecordActivity, type ReconcileReport } from "./workbook-record-activity-reconcile";
import { createWorkspaceFrontendReadinessSource, validateActivityMaintenanceTarget } from "./workspace-frontend-readiness";

installSurrealWriteFence();
function report(result: ReconcileReport, privateView: boolean) {
  return { version: result.version, guardEnabled: result.guardEnabled, updated: result.updated,
    missingPhysical: result.missingPhysical, unsafeRegistrations: result.unsafeRegistrations,
    current: result.rows.filter(row => row.definition === "current").length,
    exactOld: result.rows.filter(row => row.definition === "legacy").length,
    eligible: result.rows.filter(row => row.eligible).length,
    custom: result.rows.filter(row => row.definition === "custom").length,
    missing: result.rows.filter(row => row.definition === "missing").length,
    unbound: result.rows.filter(row => !row.bound).length,
    ...(privateView ? { rows: result.rows } : {}),
  };
}
const timeout = setTimeout(() => { console.error("activity maintenance result unconfirmed"); process.exit(2); }, 15 * 60 * 1000);
const db = createServerSurreal();
try {
  const args = process.argv.slice(2);
  if (args[0] !== "--database" || !args[1] || args.slice(2).some(arg => !["--apply","--private"].includes(arg))
    || new Set(args.slice(2)).size !== args.slice(2).length) throw new Error("invalid arguments");
  const database = args[1], apply = args.includes("--apply"), privateView = args.includes("--private");
  if (privateView && (!process.stdout.isTTY || process.env.CI || process.env.GITHUB_ACTIONS)) throw new Error("private report not available");
  // No automated rollout or worker invokes the mutating action; only the
  // explicit maintenance invocation for one verified physical target may do so.
  await db.connect(env.SURREAL_URL, { authentication: { username: env.SURREAL_ROOT_USER, password: env.SURREAL_ROOT_PASS } });
  const connection = { use: (scope: { namespace: string; database: string }) => db.use(scope),
    query: (sql: string, params?: Record<string, unknown>) => db.query(sql, params).collect() };
  const source = createWorkspaceFrontendReadinessSource(connection, env.SURREAL_NS);
  const excluded = ["_system", env.CONTENT_DATABASE];
  const before = await validateActivityMaintenanceTarget(source, database, excluded, apply);
  await connection.use({ namespace: env.SURREAL_NS, database });
  const result = await reconcileWorkbookRecordActivity(connection, { apply });
  const readback = await reconcileWorkbookRecordActivity(connection);
  const end = await validateActivityMaintenanceTarget(source, database, excluded, apply);
  if (end.fingerprint !== before.fingerprint) throw new Error("maintenance registration changed");
  console.log(JSON.stringify({ applied: apply, before: report(result, privateView), readback: report(readback, privateView) }));
} catch {
  console.error("activity maintenance result unconfirmed; no automatic continuation");
  process.exitCode = 2;
} finally {
  clearTimeout(timeout);
  await closeSurrealBounded(db);
}
