import { createHash } from "node:crypto";
import { RecordId } from "surrealdb";
import { z } from "zod";

const namePattern = /^[a-z0-9_]+$/u;
const integer = z.number().int().min(0);
const id = z.custom<RecordId>(value => value instanceof RecordId);
const workspaceRow = z.object({
  id, db_name: z.string().regex(namePattern), status: z.string(),
  paused: z.boolean(), teardown: z.boolean(),
  provisioning_database_id: integer.nullish(),
  provisioning_database_marker: z.string().nullish(),
});
const reserveRow = z.object({
  id, db_name: z.string().regex(namePattern), physical_id: integer,
  marker: z.string().min(1), version: integer, ready: z.boolean(),
});
const physicalRow = z.object({
  name: z.string().min(1), id: integer.nullish(), comment: z.string().nullish(),
});
const inventoryResult = z.tuple([
  z.array(workspaceRow), z.array(reserveRow), z.object({ databases: z.array(physicalRow) }),
  z.object({ tables: z.record(z.string(), z.string()) }),
]);
type Workspace = z.infer<typeof workspaceRow>;
type Reserve = z.infer<typeof reserveRow>;
type Physical = z.infer<typeof physicalRow>;
type Inventory = { workspaces: Workspace[]; reserves: Reserve[]; physical: Physical[] };
const workspaceStatuses = new Set(["active", "archived", "failed", "provisioning", "provisioning_error"]);
const identity = (value: RecordId) => JSON.stringify([value.table.name, value.id]);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sorting = <T>(list: T[], key: (value: T) => string) => [...list].sort((a, b) => key(a).localeCompare(key(b)));

export const FRONTEND_INVENTORY_SQL = `SELECT id, db_name, status,
  upgrade_hold != NONE AS paused,
  IF hosted_purge_started_at != NONE OR test_origin = "test-teardown" { true } ELSE { false } AS teardown,
  provisioning_database_id, provisioning_database_marker FROM workspace;
SELECT id, db_name, physical_id, marker, version, ready FROM workspace_reserve;
INFO FOR NS STRUCTURE;
INFO FOR DB;`;

export type FrontendReadinessSource = {
  readInventory(): Promise<unknown>;
  readDatabase(database: string, reserveMarker?: string): Promise<{ version: unknown; seal?: unknown }>;
};
export type ReadinessIssue =
  | "inventory-unreadable" | "inventory-changed" | "implicated-database-missing"
  | "duplicate-registration" | "unknown-status" | "pending-registration"
  | "physical-identity-mismatch" | "version-unconfirmed" | "below-minimum"
  | "reserve-version-mismatch" | "read-failed";
export type ReadinessDatabase = {
  kind: "workspace" | "reserve"; database: string; paused: boolean;
  actualVersion: number | null; issues: ReadinessIssue[];
  /** Internal lifecycle evidence. Never an admission result or public receipt field. */
  normalProvisioning: boolean;
};
export type FrontendReadiness = {
  minimumSchemaVersion: number; stable: boolean; inventoryDigest: string | null;
  pass: boolean; issues: ReadinessIssue[]; databases: ReadinessDatabase[];
  ignoredUnregistered: number;
  reserveWaitExpired?: boolean;
};
export type PublicFrontendReadiness = {
  minimumSchemaVersion: number; stable: boolean; inventoryDigest: string | null;
  pass: boolean; counts: {
    workspaces: number; reserves: number; checked: number; paused: number;
    blocked: number; ignoredUnregistered: number;
    minimumObserved: number | null; maximumObserved: number | null;
  };
  issues: Record<ReadinessIssue, number>;
};

function parseInventory(raw: unknown): Inventory {
  const [workspaces, reserves, physical, system] = inventoryResult.parse(raw);
  if (!Object.hasOwn(system.tables, "workspace") || !Object.hasOwn(system.tables, "workspace_reserve")) {
    throw new Error("registration catalog unavailable");
  }
  return { workspaces, reserves, physical: physical.databases };
}

function inventoryFingerprint(inv: Inventory) {
  const names = new Set([...inv.workspaces, ...inv.reserves].map(row => row.db_name));
  // Unregistered independent databases do not participate in the web gate.
  // A physical database that becomes registered is included in the next
  // snapshot and changes the fingerprint; relevant identities/status changes
  // cannot masquerade as the same inventory size.
  return hash({
    workspaces: sorting(inv.workspaces, row => identity(row.id)).map(row => ({
      id: identity(row.id), name: row.db_name, status: row.status, paused: row.paused, teardown: row.teardown,
      physical: row.provisioning_database_id ?? null, marker: row.provisioning_database_marker ?? null,
    })),
    reserves: sorting(inv.reserves, row => identity(row.id)).map(row => ({
      id: identity(row.id), name: row.db_name, ready: row.ready, version: row.version, physical: row.physical_id, marker: row.marker,
    })),
    physical: sorting(inv.physical.filter(row => names.has(row.name)), row => row.name).map(row => ({
      name: row.name, id: row.id ?? null, comment: row.comment ?? null,
    })),
  });
}

function versionOf(raw: unknown): number | null {
  const checked = integer.safeParse(raw);
  return checked.success ? checked.data : null;
}

/** Authorized, read-only inventory and actual-version checks. No cached
 * workspace version, readiness endpoint, or reserve version can replace an
 * actual scoped schema_version:current readback. */
export async function checkWorkspaceFrontendReadiness(
  source: FrontendReadinessSource, minimumSchemaVersion: number, excludedDatabases: readonly string[],
  signal?: AbortSignal,
): Promise<FrontendReadiness> {
  if (!Number.isSafeInteger(minimumSchemaVersion) || minimumSchemaVersion < 119) {
    throw new Error("invalid minimum for the declared frontend schema gate");
  }
  const result: FrontendReadiness = {
    minimumSchemaVersion, stable: false, inventoryDigest: null, pass: false,
    issues: [], databases: [], ignoredUnregistered: 0,
  };
  signal?.throwIfAborted();
  let before: Inventory;
  try { before = parseInventory(await source.readInventory()); }
  catch { result.issues.push("inventory-unreadable"); return result; }
  signal?.throwIfAborted();
  const fingerprint = inventoryFingerprint(before);
  result.inventoryDigest = fingerprint;
  const targets = [
    ...before.workspaces.map(row => ({ kind: "workspace" as const, row })),
    ...before.reserves.map(row => ({ kind: "reserve" as const, row })),
  ];
  const registered = new Set(targets.map(target => target.row.db_name));
  const excluded = new Set(excludedDatabases);
  result.ignoredUnregistered = before.physical.filter(row => !registered.has(row.name) && !excluded.has(row.name)).length;
  // Register all rows, including paused, archived, and pending rows. A
  // registered physical database missing from the catalog is not an empty
  // successful inventory; the owner must resolve it before publication.
  for (const target of targets) {
    signal?.throwIfAborted();
    const { kind, row } = target;
    const db: ReadinessDatabase = {
      kind, database: row.db_name, paused: kind === "workspace" && row.paused,
      actualVersion: null, issues: [], normalProvisioning: false,
    };
    result.databases.push(db);
    const matching = before.physical.filter(physical => physical.name === row.db_name);
    const add = (reason: ReadinessIssue) => { if (!db.issues.includes(reason)) db.issues.push(reason); };
    if (targets.filter(t => t.row.db_name === row.db_name).length !== 1 || excluded.has(row.db_name) || matching.length > 1) {
      add("duplicate-registration"); continue;
    }
    if (kind === "workspace") {
      if (!workspaceStatuses.has(row.status)) add("unknown-status");
      if (row.status === "provisioning" || row.status === "provisioning_error" || row.teardown) add("pending-registration");
      // The foreground creator may register before it creates a physical DB.
      // A recorded physical identity which subsequently disappears is different.
      db.normalProvisioning = row.status === "provisioning" && !row.paused && !row.teardown
        && (matching.length === 1 || (row.provisioning_database_id == null && row.provisioning_database_marker == null));
    } else if (!row.ready) {
      add("pending-registration");
      // The reserve producer atomically registers its one unfinished builder
      // together with its physical DB; other unready records are not evidence
      // of that normal path. Identity verification below still applies.
      // A builder may have registered before the new release. Its target
      // version is not an admission check until the reserve is sealed.
      db.normalProvisioning = row.id.table.name === "workspace_reserve" && row.id.id === "builder"
        && matching.length === 1;
    }
    if (matching.length !== 1) { add("implicated-database-missing"); continue; }
    const physical = matching[0]!;
    if (physical.id == null) add("physical-identity-mismatch");
    if (kind === "reserve") {
      if (physical.id !== row.physical_id || physical.comment !== row.marker) add("physical-identity-mismatch");
    } else if (row.provisioning_database_id != null || row.provisioning_database_marker != null) {
      if (row.provisioning_database_id == null || row.provisioning_database_marker == null
        || physical.id !== row.provisioning_database_id || physical.comment !== row.provisioning_database_marker) add("physical-identity-mismatch");
    }
    if (db.issues.includes("physical-identity-mismatch")) continue;
    try {
      const read = await source.readDatabase(row.db_name, kind === "reserve" ? row.marker : undefined);
      db.actualVersion = versionOf(read.version);
      if (db.actualVersion === null) add("version-unconfirmed");
      else if (db.actualVersion < minimumSchemaVersion) add("below-minimum");
      // A ready reserve's admitted version and immutable seal must agree with
      // its real current version; the registry alone is never proof.
      if (kind === "reserve" && row.ready
        && (db.actualVersion === null || db.actualVersion !== row.version || versionOf(read.seal) !== db.actualVersion)) {
        add("reserve-version-mismatch");
      }
    } catch { add("read-failed"); }
    signal?.throwIfAborted();
  }
  signal?.throwIfAborted();
  try {
    const after = parseInventory(await source.readInventory());
    result.stable = inventoryFingerprint(after) === fingerprint;
    if (!result.stable) result.issues.push("inventory-changed");
  } catch { result.issues.push("inventory-unreadable"); }
  signal?.throwIfAborted();
  result.pass = result.stable && result.issues.length === 0 && result.databases.every(db => db.issues.length === 0);
  return result;
}

// Finite allowance for actual, normal provisioning. Existing release CLI and
// SSH limits remain larger; no per-target or per-round renewal of this budget.
export const FRONTEND_PROVISIONING_WAIT_MS = 780_000;
export const FRONTEND_PROVISIONING_POLL_MS = 15_000;

function canReadinessWait(result: FrontendReadiness, alreadyWaiting: boolean): boolean {
  if (result.issues.some(issue => issue !== "inventory-changed")) return false;
  const blocked = result.databases.filter(db => db.issues.length > 0);
  if (blocked.length === 0) {
    // A fresh complete scan may have become unstable while a previous normal
    // provisioning round was still settling. Never accept that scan itself.
    return alreadyWaiting && result.issues.includes("inventory-changed");
  }
  return blocked.every(db => db.normalProvisioning && db.issues.includes("pending-registration")
    && db.issues.every(issue => ["pending-registration", "implicated-database-missing", "version-unconfirmed", "below-minimum"].includes(issue)));
}

/** Repeat the unchanged complete gate, never a subset or a cached pass.
 * Known normal provisioning can settle; every other observed failure stops.
 * A single monotonic deadline includes scans, sleeps, and any new arrivals. */
export async function waitForWorkspaceFrontendReadiness(
  source: FrontendReadinessSource, minimumSchemaVersion: number, excludedDatabases: readonly string[],
  options: { maxWaitMs?: number; pollMs?: number; startedAt?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<FrontendReadiness> {
  const { maxWaitMs = FRONTEND_PROVISIONING_WAIT_MS, pollMs = FRONTEND_PROVISIONING_POLL_MS,
    now = () => performance.now(), sleep = ms => Bun.sleep(ms) } = options;
  if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs <= 0 || !Number.isSafeInteger(pollMs) || pollMs <= 0) {
    throw new Error("invalid readiness wait budget");
  }
  const start = options.startedAt ?? now();
  if (!Number.isFinite(start) || start > now()) throw new Error("invalid readiness start time");
  const deadline = start + maxWaitMs;
  let last: FrontendReadiness | undefined;
  // A deadline during an unfinished scan cannot be represented as a complete
  // inventory. Produce only an existing anonymous failure category, no receipt
  // implying version coverage. In-flight SDK reads are never retried in parallel.
  const unconfirmed = (): FrontendReadiness => ({ minimumSchemaVersion, stable: false, inventoryDigest: null,
    pass: false, issues: ["read-failed"], databases: [], ignoredUnregistered: 0 });
  function expired(result: FrontendReadiness): FrontendReadiness {
    const building = (round: FrontendReadiness | undefined) => round?.databases.some(db =>
      db.kind === "reserve" && db.normalProvisioning && db.issues.includes("pending-registration"));
    return building(result) || building(last) ? { ...result, pass: false, reserveWaitExpired: true } : result;
  }
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) return expired(last ?? unconfirmed());
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let round: FrontendReadiness | undefined;
    try {
      const timeout = new Promise<undefined>(resolve => {
        timer = setTimeout(() => { resolve(undefined); controller.abort(); }, remaining);
      });
      round = await Promise.race([
        checkWorkspaceFrontendReadiness(source, minimumSchemaVersion, excludedDatabases, controller.signal), timeout,
      ]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
    if (!round) return expired(unconfirmed());
    // A result resolving after the deadline is not usable, even if complete.
    if (now() >= deadline) return expired(round.pass ? unconfirmed() : round);
    if (round.pass || !canReadinessWait(round, last !== undefined)) return round;
    last = round;
    const sleepRemaining = deadline - now();
    if (sleepRemaining <= 0) return expired(last);
    await sleep(Math.min(pollMs, sleepRemaining));
  }
}

const reasons = ["inventory-unreadable", "inventory-changed", "implicated-database-missing", "duplicate-registration",
  "unknown-status", "pending-registration", "physical-identity-mismatch", "version-unconfirmed", "below-minimum",
  "reserve-version-mismatch", "read-failed"] as const;

/** Public deployment evidence intentionally contains no tenant/workspace name,
 * ID, marker, database identifiers, error text, credentials, or row contents. */
export function publicFrontendReadiness(result: FrontendReadiness): PublicFrontendReadiness {
  const versions = result.databases.flatMap(db => db.actualVersion === null ? [] : [db.actualVersion]);
  const issues = Object.fromEntries(reasons.map(reason => [reason,
    Number(result.issues.includes(reason)) + result.databases.filter(db => db.issues.includes(reason)).length,
  ])) as Record<ReadinessIssue, number>;
  return {
    minimumSchemaVersion: result.minimumSchemaVersion, stable: result.stable,
    inventoryDigest: result.inventoryDigest, pass: result.pass,
    counts: {
      workspaces: result.databases.filter(db => db.kind === "workspace").length,
      reserves: result.databases.filter(db => db.kind === "reserve").length,
      checked: versions.length, paused: result.databases.filter(db => db.paused).length,
      blocked: result.databases.filter(db => db.issues.length > 0).length, ignoredUnregistered: result.ignoredUnregistered,
      minimumObserved: versions.length ? Math.min(...versions) : null,
      maximumObserved: versions.length ? Math.max(...versions) : null,
    },
    issues,
  };
}

export type FrontendReadinessReceipt = PublicFrontendReadiness & {
  format: "workspace-frontend-readiness-v1";
  targetSha: string;
  deploymentId: string;
  generatedAt: string;
};
export function createFrontendReadinessReceipt(
  readiness: FrontendReadiness, target: { sha: string; deploymentId: string }, now = new Date(),
): FrontendReadinessReceipt {
  if (!/^[0-9a-f]{40}$/u.test(target.sha) || !/^[1-9][0-9]*-[1-9][0-9]*$/u.test(target.deploymentId)
    || !Number.isFinite(now.valueOf())) throw new Error("invalid release receipt identity");
  return { format: "workspace-frontend-readiness-v1", targetSha: target.sha,
    deploymentId: target.deploymentId, generatedAt: now.toISOString(), ...publicFrontendReadiness(readiness) };
}

export type ReadonlyCatalogConnection = {
  use(scope: { namespace: string; database: string }): Promise<unknown>;
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};

/** Reads only the registered target list and current version records.
 * All database context changes are sequential and connection-local. */
export function createWorkspaceFrontendReadinessSource(
  connection: ReadonlyCatalogConnection, namespace: string,
): FrontendReadinessSource {
  return {
    async readInventory() {
      await connection.use({ namespace, database: "_system" });
      return connection.query(FRONTEND_INVENTORY_SQL);
    },
    async readDatabase(database, reserveMarker) {
      if (!namePattern.test(database)) throw new Error("invalid database identifier");
      await connection.use({ namespace, database });
      const [info] = z.tuple([z.object({ tables: z.record(z.string(), z.string()) })]).parse(await connection.query("INFO FOR DB;"));
      if (!Object.hasOwn(info.tables, "schema_version")) return { version: undefined };
      const response = await connection.query(reserveMarker === undefined
        ? "SELECT VALUE version FROM ONLY schema_version:current;"
        : "SELECT VALUE version FROM ONLY schema_version:current; SELECT VALUE version FROM ONLY type::record('schema_version', $marker);",
      reserveMarker === undefined ? undefined : { marker: reserveMarker });
      if (!Array.isArray(response) || response.length !== (reserveMarker === undefined ? 1 : 2)) throw new Error("unexpected version readback");
      return { version: response[0], seal: response[1] };
    },
  };
}

/** Explicit maintenance selection: it must be a unique existing registered
 * physical workspace/reserve. Do not infer ownership from a name prefix. */
export async function validateActivityMaintenanceTarget(
  source: FrontendReadinessSource, database: string, excluded: readonly string[], apply: boolean,
) {
  if (!namePattern.test(database) || excluded.includes(database)) throw new Error("invalid maintenance target");
  const inventory = parseInventory(await source.readInventory());
  const workspaces = inventory.workspaces.filter(row => row.db_name === database);
  const reserves = inventory.reserves.filter(row => row.db_name === database);
  const identities = inventory.physical.filter(row => row.name === database);
  if (workspaces.length + reserves.length !== 1 || identities.length !== 1 || identities[0]!.id == null) {
    throw new Error("maintenance target is not uniquely registered");
  }
  const physical = identities[0]!;
  const workspace = workspaces[0], reserve = reserves[0];
  if (workspace) {
    if ((workspace.provisioning_database_id != null || workspace.provisioning_database_marker != null)
      && (workspace.provisioning_database_id == null || workspace.provisioning_database_marker == null
        || workspace.provisioning_database_id !== physical.id || workspace.provisioning_database_marker !== physical.comment)) {
      throw new Error("maintenance workspace identity mismatch");
    }
    if (apply && (workspace.paused || workspace.teardown || !["active","archived"].includes(workspace.status))) {
      throw new Error("maintenance workspace not in a stable lifecycle");
    }
  } else if (reserve && (reserve.physical_id !== physical.id || reserve.marker !== physical.comment || (apply && !reserve.ready))) {
    throw new Error("maintenance reserve identity or state mismatch");
  }
  return { fingerprint: inventoryFingerprint(inventory) };
}
