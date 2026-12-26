import type { WorkspaceTemplateScript } from "@surreal-ck/shared/workspace-template";
import { z } from "zod";
import type { MigrationClient } from "./migration-runner";

// The four managed resource tables share the permission boundaries installed by
// migrations 074, 089, 092 and 104. This contract is the resulting metadata, not
// the historical table definitions (which must not overwrite current tables).
const tables = ["research_session", "resource_embedding", "resource_item", "workspace_embedding_profile"] as const;
const actions = ["create", "delete", "select", "update"] as const;
type Table = typeof tables[number];
type Action = typeof actions[number];
const permission = z.union([z.boolean(), z.string()]);
const permissionsSchema = z.object({ create: permission, delete: permission, select: permission, update: permission });
const snapshotSchema = z.object({
  permissions: z.array(z.object({ name: z.enum(tables), permissions: permissionsSchema })),
  researchIdentity: z.string(),
  itemIdentity: z.string(),
});
type Snapshot = z.infer<typeof snapshotSchema>;
type Permissions = z.infer<typeof permissionsSchema>;

const memberBoundary = "session::ac() != 'meeting_v2_gateway' AND fn::record_member_active() AND ";
const writeBoundary = "fn::workspace_writes_allowed() AND ";

function predicate(table: Table, action: Action, legacyUser: boolean, member: boolean): string {
  const user = legacyUser ? "$auth" : "fn::current_user()";
  if (table === "research_session" && action !== "create") return `created_by = ${user} OR ${user}.is_admin = true`;
  if (action === "select" || table === "research_session" ||
      ((table === "resource_item" || table === "resource_embedding") && action !== "delete")) return `${user} != NONE`;
  return member ? "false" : `${user}.is_admin = true`;
}

function policy(table: Table, kind: "current" | "earlier" | "earlierMember", legacyUser = false): Permissions {
  return Object.fromEntries(actions.map(action => {
    const member = kind !== "earlier";
    const base = predicate(table, action, legacyUser, member);
    const prefix = (member ? memberBoundary : "") + (action === "select" ? "" : writeBoundary);
    const condition = kind === "current"
      ? `(IF session::ac() = 'system_workbook' { false } ELSE { IF session::ac() = 'roster_meeting_gateway' { false } ELSE { ${base} } })`
      : prefix && base.includes(" OR ") ? `(${base})` : base;
    return [action, prefix + condition];
  })) as Permissions;
}

function fieldDefinition(table: "research_session" | "resource_item", legacy = false): string {
  return `DEFINE FIELD created_by ON ${table} TYPE record<user> DEFAULT ${legacy ? "$auth" : "fn::current_user()"} PERMISSIONS FULL`;
}

export function currentResourceLibrarySnapshot(): Snapshot {
  return {
    permissions: tables.map(name => ({ name, permissions: policy(name, "current") })),
    researchIdentity: fieldDefinition("research_session"),
    itemIdentity: fieldDefinition("resource_item"),
  };
}

function snapshotSql(prefix: string): string {
  return `LET $${prefix}_catalog = (INFO FOR DB STRUCTURE);
LET $${prefix}_permissions = SELECT name, permissions FROM $${prefix}_catalog.tables WHERE name IN $resource_tables ORDER BY name;
LET $${prefix}_research = (INFO FOR TABLE research_session);
LET $${prefix}_item = (INFO FOR TABLE resource_item);
LET $${prefix}_snapshot = { permissions: $${prefix}_permissions, researchIdentity: $${prefix}_research.fields.created_by, itemIdentity: $${prefix}_item.fields.created_by };`;
}
const SNAPSHOT_SQL = `${snapshotSql("resource_before")}\nRETURN $resource_before_snapshot;`;

function samePolicy(left: Permissions, right: Permissions): boolean {
  return actions.every(action => left[action] === right[action]);
}
function sameSnapshot(left: Snapshot, right: Snapshot): boolean {
  return left.researchIdentity === right.researchIdentity && left.itemIdentity === right.itemIdentity &&
    left.permissions.length === right.permissions.length && left.permissions.every((entry, index) => {
      const expected = right.permissions[index];
      return expected?.name === entry.name && samePolicy(entry.permissions, expected.permissions);
    });
}

async function readSnapshot(db: MigrationClient): Promise<Snapshot> {
  const results = await db.query(SNAPSHOT_SQL, { resource_tables: [...tables] });
  return snapshotSchema.parse(Array.isArray(results) ? results.at(-1) : undefined);
}

/** Check the installed post-104 contract before reporting a workspace ready.
 * Only repair exact known historical definitions on managed tables, never
 * replace unknown/custom rules with broader defaults. */
export async function ensureCurrentResourceLibrary(
  db: MigrationClient,
  scripts: readonly WorkspaceTemplateScript[],
  readinessOnly: boolean,
): Promise<boolean> {
  const expected = currentResourceLibrarySnapshot();
  const before = await readSnapshot(db);
  if (sameSnapshot(before, expected)) return false;
  if (readinessOnly) throw new Error("resource library definition is not ready");

  const changes: string[] = [];
  const seen = new Map(before.permissions.map(entry => [entry.name, entry.permissions]));
  const missing = tables.filter(name => !seen.has(name));
  // The two embedding tables have no later table/field migrations after 022.
  // Missing resource item/session requires a separate schema-restoration path,
  // not an incomplete historical replay.
  if (missing.some(name => name !== "resource_embedding" && name !== "workspace_embedding_profile")) {
    throw new Error("resource library definition needs schema restoration");
  }
  if (missing.length) {
    const creation = scripts.find(script => script.version === 8);
    if (!creation) throw new Error("resource library repair migration is unavailable");
    // This script uses IF NOT EXISTS, preserving existing tables and fields.
    changes.push(creation.sql);
  }
  for (const { name, permissions } of expected.permissions) {
    const previous = seen.get(name);
    if (previous && samePolicy(previous, permissions)) continue;
    if (previous) {
      const known = samePolicy(previous, policy(name, "earlier")) ||
        samePolicy(previous, policy(name, "earlierMember")) ||
        ((name === "resource_embedding" || name === "workspace_embedding_profile") &&
          (samePolicy(previous, policy(name, "earlier", true)) || samePolicy(previous, policy(name, "earlierMember", true))));
      if (!known) throw new Error("resource library definition requires review");
    }
    changes.push(`ALTER TABLE ${name} PERMISSIONS ${actions.map(action => `FOR ${action} WHERE ${permissions[action]}`).join(" ")};`);
  }
  for (const [name, current] of [["research_session", before.researchIdentity], ["resource_item", before.itemIdentity]] as const) {
    if (current === fieldDefinition(name)) continue;
    if (current !== fieldDefinition(name, true)) throw new Error("resource library identity requires review");
    changes.push(`DEFINE FIELD OVERWRITE created_by ON TABLE ${name} TYPE record<user> DEFAULT fn::current_user();`);
  }
  // Check the read snapshot inside the write transaction, so a concurrent
  // metadata change cannot be overwritten by an outdated repair plan. The
  // final exact metadata check is also part of the transaction's commit.
  await db.query(`BEGIN TRANSACTION;
${snapshotSql("resource_before")}
IF $resource_before_snapshot != $resource_previous { THROW "resource library definition changed"; };
${changes.join("\n")}
${snapshotSql("resource_after")}
IF $resource_after_snapshot != $resource_expected { THROW "resource library definition verification failed"; };
COMMIT TRANSACTION;`, { resource_tables: [...tables], resource_previous: before, resource_expected: expected });
  if (!sameSnapshot(await readSnapshot(db), expected)) throw new Error("resource library definition verification failed");
  return true;
}
