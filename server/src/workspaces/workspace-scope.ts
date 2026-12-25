import type { ListWorkspacesResponse, WorkspaceListItem } from "@surreal-ck/shared/dto";
import { getRootDatabaseSession } from "../db/root-connection";
import { dateTimeTimestamp, toIsoDateTimeString } from "../db/surreal-values";
import { env } from "../env";
import { HttpError } from "../http-error";
import { isWorkspaceScopeTarget } from "./workspace-scope-target";
import { viewerPolicyEnabled, workspaceViewerDecisionSql } from "./workspace-ticket-role";
import { isWorkspaceReadOnly } from "./workspace-write-access";
import {
  evaluateWorkspaceScopeGate,
  type WorkspaceScopeGateSnapshot,
} from "./scope-gate";

export type SurrealTokenScope = {
  db: string;
  ac: "admin" | "participant";
  workspaceReadOnly?: true;
  viewerPolicy?: true;
};

/** Only the backend reads the control plane; onboarding grants no database scope. */
const SYSTEM_DATABASE = "_system";

export type DefaultScopeResult =
  | {
      kind: "scope";
      scope: SurrealTokenScope;
      /** `_system.system_admin` 表是否已有任意行。 */
      canCreateWorkspace: boolean;
    }
  | { kind: "onboarding"; canCreateWorkspace: true }
  | {
      kind: "login-denied";
      reason: "no-workspace";
    };

export type DefaultScopeInput = {
  subject: string;
  email?: string;
};

export type SwitchWorkspaceInput = {
  subject: string;
  email?: string;
  workspaceSlug?: string;
  dbName?: string;
  /** IdP 激活（activateUserByInvitationToken / 邮箱验证流程）后 email_verified 才为 true。
   * 按邮箱绑定主体时必须为 true——未验证邮箱不能证明受邀人持有该邮箱。 */
  emailVerified?: boolean;
};

export type SwitchWorkspaceResult =
  | {
      kind: "switched";
      scope: SurrealTokenScope;
    }
  | {
      kind: "forbidden";
    }
  | {
      kind: "drift";
    };

export type CollaborationScopeInput = {
  subject: string;
  workspaceSlug?: string;
  dbName?: string;
};

/**
 * 协作 scope 只会把当前主体降为同一 workspace 的 participant；
 * 不返回 admin，不写 membership / last_selected_at。
 */
export type CollaborationScopeResult =
  | {
      kind: "participant";
      scope: { db: string; ac: "participant" };
    }
  | {
      kind: "forbidden";
    }
  | {
      /** workspace 库中没有与 subject 精确绑定、未禁用的真人 user 行。 */
      kind: "member-missing";
    };

type LiveScopeResult =
  | { kind: "active"; scope: SurrealTokenScope }
  | Exclude<CollaborationScopeResult, { kind: "participant" }>;

/** `_system.system_admin` 表是否已有任意行决定 `canCreate`；有行即允许创建 workspace。 */
export type ListWorkspacesResult = ListWorkspacesResponse;

export type RenewalScopeResult =
  | { kind: "active"; scope: SurrealTokenScope }
  | { kind: "forbidden" }
  | { kind: "member-missing" };

type PendingInviteInput = { subject: string; email?: string; emailVerified: boolean; dbName: string; workspaceSlug: string };
type PendingInviteState = "pending" | "member-missing" | "unverifiable";

export interface WorkspaceScopeModule {
  getDefaultScope(input: DefaultScopeInput): Promise<DefaultScopeResult>;
  listWorkspaces(input: { subject: string; email?: string }): Promise<ListWorkspacesResult>;
  switchWorkspace(input: SwitchWorkspaceInput): Promise<SwitchWorkspaceResult>;
  resolveCollaborationScope(input: CollaborationScopeInput): Promise<CollaborationScopeResult>;
  /**
   * 静默续期专用只读重签：保留成员真实角色（admin 不降级），
   * 不写 membership / last_selected_at——默认工作区排序不受续期影响。
   */
  resolveRenewalScope(input: CollaborationScopeInput & { dbName: string }): Promise<RenewalScopeResult>;
  /** 登录选择器：只核对已有主体绑定和当前角色，不修改成员、不签票。 */
  resolveStartupChoice(input: CollaborationScopeInput & { dbName: string; workspaceSlug: string }): Promise<RenewalScopeResult>;
  /** 仅供显示邀请；不授予访问、不绑定、不签票。缺实现时调用方必须视为不可核验。 */
  inspectPendingInvite?(input: PendingInviteInput): Promise<PendingInviteState>;
  hasCurrentAdminScope(input: CollaborationScopeInput & { dbName: string; allowReadOnly?: true }): Promise<boolean>;
}

type Queryable = {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
  use(scope: { namespace: string; database: string }): Promise<unknown>;
};

export type WorkspaceScopeSessionFactory = (database: string, namespace: string) => Promise<Queryable>;

export type WorkspaceScopeModuleOptions = {
  db?: Queryable;
  getDbSession?: WorkspaceScopeSessionFactory;
  namespace?: string;
};

async function defaultGetDbSession(database: string, namespace: string): Promise<Queryable> {
  return getRootDatabaseSession(database, namespace);
}

async function useInjectedDb(db: Queryable, namespace: string, database: string): Promise<Queryable> {
  await db.use({ namespace, database });
  return db;
}

function isWorkspaceScopeModuleOptions(input: Queryable | WorkspaceScopeModuleOptions): input is WorkspaceScopeModuleOptions {
  return !("query" in input);
}

/** 查 `_system.system_admin` 是否已有任意行。调用方需已 use 到 _system。 */
async function hasSystemAdminRows(db: Queryable): Promise<boolean> {
  const result = await db.query("SELECT VALUE id FROM system_admin LIMIT 1;");
  const rows = Array.isArray(result) ? result[0] : undefined;
  return Array.isArray(rows) && rows.length > 0;
}

type WorkspaceIndexRow = {
  id?: unknown;
  subject?: unknown;
  db_name?: unknown;
  role?: unknown;
  last_selected_at?: unknown;
  joined_at?: unknown;
  email?: unknown;
  workspace?: {
    id?: unknown;
    slug?: unknown;
    db_name?: unknown;
    name?: unknown;
    status?: unknown;
    desired_entitlement?: unknown;
    applied_entitlement?: unknown;
    desired_quota_projection?: unknown;
    applied_quota_projection?: unknown;
    quota_migration_state?: unknown;
    upgrade_hold?: unknown;
  };
};

const upgradeHeld = (row: WorkspaceIndexRow) => row.workspace?.upgrade_hold != null;

function rowsFromQueryResult(result: unknown): WorkspaceIndexRow[] {
  const rows = Array.isArray(result) ? result[0] : undefined;
  return Array.isArray(rows) ? (rows as WorkspaceIndexRow[]) : [];
}

function timestamp(value: unknown): number {
  return dateTimeTimestamp(value);
}

function rowToScope(row: WorkspaceIndexRow): SurrealTokenScope | null {
  if (!isWorkspaceScopeTarget(row.db_name) || row.workspace?.db_name !== row.db_name) return null;
  if (row.role !== "admin" && row.role !== "participant") return null;

  return {
    db: row.db_name,
    ac: row.role,
  };
}

function rowToWorkspaceListItem(row: WorkspaceIndexRow): WorkspaceListItem | null {
  const scope = rowToScope(row);
  if (!scope) return null;
  if (row.workspace?.status !== "active") return null;
  if (typeof row.workspace.slug !== "string") return null;
  if (typeof row.workspace.name !== "string") return null;

  return {
    slug: row.workspace.slug,
    name: row.workspace.name,
    dbName: scope.db,
    role: scope.ac,
    lastSelectedAt: toIsoDateTimeString(row.last_selected_at),
    // 受邀未激活的常态：登记行按 email 落名单但 subject 未绑。
    // 名单只显示「待加入」，不写任何数据；用户选中后才走 switchWorkspace 绑定。
    ...(row.subject === null || row.subject === undefined || row.subject === "" ? { pending: true as const } : {}),
    ...(upgradeHeld(row) ? { upgradeHold: true as const } : {}),
  };
}

function sortWorkspaceRows(left: WorkspaceIndexRow, right: WorkspaceIndexRow): number {
  const selectedDiff = timestamp(right.last_selected_at) - timestamp(left.last_selected_at);
  if (selectedDiff !== 0) return selectedDiff;
  return timestamp(left.joined_at) - timestamp(right.joined_at);
}

function identityFilter(input: { subject: string; email?: string }): {
  sql: string;
  params: { subject: string; email?: string };
} {
  const email = input.email?.trim();
  if (!email) {
    return {
      sql: "subject = $subject",
      params: { subject: input.subject },
    };
  }

  return {
    sql: "(subject = $subject OR (subject = NONE AND email = $email))",
    params: { subject: input.subject, email },
  };
}

function needsSubjectBind(row: WorkspaceIndexRow, subject: string): boolean {
  return row.subject !== subject;
}

function workspaceRecordId(row: WorkspaceIndexRow): unknown {
  return row.workspace?.id;
}

type RuntimeQuotaRow = {
  ledger_state?: unknown;
  usage_trusted?: unknown;
  last_native_audit_at?: unknown;
  service_mode?: unknown;
};

async function loadScopeGateSnapshot(
  client: Queryable,
  row: WorkspaceIndexRow,
): Promise<WorkspaceScopeGateSnapshot & { serviceMode: unknown }> {
  const workspaceId = workspaceRecordId(row);
  let runtime: RuntimeQuotaRow | null = null;

  if (workspaceId !== undefined && workspaceId !== null) {
    const runtimeResult = await client.query(
      `
        SELECT ledger_state, usage_trusted, last_native_audit_at, service_mode
        FROM ONLY workspace_quota_runtime
        WHERE workspace = $workspace;
      `,
      { workspace: workspaceId },
    );
    const rows = Array.isArray(runtimeResult) ? runtimeResult[0] : undefined;
    const first = Array.isArray(rows) ? rows[0] : rows;
    if (typeof first === "object" && first !== null) {
      runtime = first as RuntimeQuotaRow;
    }
  }

  return {
    status: typeof row.workspace?.status === "string" ? row.workspace.status : "failed",
    desiredEntitlement: row.workspace?.desired_entitlement as string | undefined,
    appliedEntitlement: row.workspace?.applied_entitlement as string | undefined,
    desiredQuotaProjection: row.workspace?.desired_quota_projection as string | undefined,
    appliedQuotaProjection: row.workspace?.applied_quota_projection as string | undefined,
    ledgerState: typeof runtime?.ledger_state === "string" ? runtime.ledger_state : null,
    usageTrusted: typeof runtime?.usage_trusted === "boolean" ? runtime.usage_trusted : null,
    lastNativeAuditAt: runtime?.last_native_audit_at as string | undefined,
    quotaMigrationState: row.workspace?.quota_migration_state as string | undefined,
    serviceMode: runtime?.service_mode,
  };
}

export function createWorkspaceScopeModule(input?: Queryable | WorkspaceScopeModuleOptions): WorkspaceScopeModule {
  const options = input && isWorkspaceScopeModuleOptions(input) ? input : { db: input };
  const db = options.db;
  const namespace = options.namespace ?? env.SURREAL_NS;
  const getDbSession = options.getDbSession ?? defaultGetDbSession;
  async function isScopeEligible(client: Queryable, row: WorkspaceIndexRow, admin = false, strictAdmin = false): Promise<boolean> {
    if (!rowToScope(row) || row.workspace?.status !== "active") return false;
    const snapshot = await loadScopeGateSnapshot(client, row);
    const gate = evaluateWorkspaceScopeGate(snapshot);
    if (gate.ok
      && (!admin || snapshot.serviceMode === "standard" || snapshot.serviceMode === "grace")) return true;
    if (strictAdmin) return false;
    if (!gate.ok && gate.reason !== "projection_out_of_sync" && gate.reason !== "entitlement_out_of_sync") return false;
    const database = row.workspace.db_name;
    return !db && !options.getDbSession && typeof database === "string" && await isWorkspaceReadOnly(database, client, "meeting");
  }
  async function ticketScope(client: Queryable, row: WorkspaceIndexRow, strictAdmin = false): Promise<SurrealTokenScope | null> {
    const scope = rowToScope(row);
    if (!scope || row.workspace?.status !== "active") return null;
    if (scope.ac === "admin" && upgradeHeld(row)) return { ...scope, workspaceReadOnly: true, viewerPolicy: true };
    if (!viewerPolicyEnabled(row.workspace.slug) || scope.ac !== "admin") {
      return await isScopeEligible(client, row, strictAdmin && scope.ac === "admin", strictAdmin && scope.ac === "admin") ? scope : null;
    }
    // Only the decision read is retried, after its first attempt has settled.
    // Never repeat membership binding, token issuance or receipt transactions.
    const readRole = async (connection: Queryable): Promise<"Owner" | "Viewer" | "denied" | null> => {
      const result = await connection.query(`
      BEGIN TRANSACTION;
      LET $now = time::now();
      LET $ws = SELECT status, db_name, upgrade_hold, desired_entitlement, applied_entitlement,
        desired_quota_projection, applied_quota_projection FROM ONLY $workspace;
      LET $runtime = SELECT ledger_state, usage_trusted, last_native_audit_at, service_mode
        FROM workspace_quota_runtime WHERE workspace = $workspace LIMIT 2;
      ${workspaceViewerDecisionSql("$workspace", "$ws", "$runtime", "$now", "true")}
      RETURN { kind: "role",
        target_valid: IF $ws.status = "active" AND $ws.db_name = $database { true } ELSE { false },
        role: IF $ws.db_name = $database { $viewerRole } ELSE { NONE } };
      COMMIT TRANSACTION;
    `, { workspace: workspaceRecordId(row), database: scope.db });
      const verdict = Array.isArray(result) ? result.find(value => value && typeof value === "object" && value.kind === "role") : null;
      if (verdict?.target_valid === false) return "denied";
      return verdict?.target_valid === true && (verdict.role === "Owner" || verdict.role === "Viewer") ? verdict.role : null;
    };
    let role: "Owner" | "Viewer" | "denied" | null;
    try { role = await readRole(client); }
    catch { role = null; }
    if (role === null) {
      await Bun.sleep(50);
      // Obtain a current system session and evaluate the entire decision again.
      // Only a fresh verified result may grant a role.
      try { role = await readRole(await getSystemDb()); }
      catch { role = null; }
    }
    // Unavailability is not a revocation. Returning a temporary failure
    // preserves the existing bounded renewal policy instead of a long denial
    // cooldown; it still issues no new database scope.
    if (role === null) throw new HttpError(503, "workspace-state-unavailable", "Workspace service is temporarily unavailable");
    if (role === "Viewer") return { ...scope, workspaceReadOnly: true, viewerPolicy: true };
    return role === "Owner" ? { ...scope, viewerPolicy: true } : null;
  }
  const getSystemDb = async () =>
    db ? await useInjectedDb(db, namespace, SYSTEM_DATABASE) : await getDbSession(SYSTEM_DATABASE, namespace);

  async function resolveLiveScope(input: CollaborationScopeInput, admin: boolean, onlyBoundRole?: "renewal" | "startup", allowReadOnly = false): Promise<LiveScopeResult> {
    const renewal = onlyBoundRole === "renewal";
    const subject = input.subject.trim();
    if (!subject || (onlyBoundRole && !input.dbName)
      || (input.dbName !== undefined && !isWorkspaceScopeTarget(input.dbName))) return { kind: "forbidden" };
    const client = await getSystemDb();
    if (await isExpiredTestSubjectForScope(client, { subject })) {
      return { kind: "forbidden" };
    }
    // 只接受已按 subject 绑定的 membership；不走 email 待绑定路径，也不绑定/改写任何行。
    const result = input.dbName
      ? await client.query(
          `
            SELECT id, subject, db_name, role, workspace
            FROM user_workspace_index
            WHERE subject = $subject AND disabled_at = NONE AND db_name = $dbName
            FETCH workspace;
          `,
          { subject, dbName: input.dbName },
        )
      : await client.query(
          `
            SELECT id, subject, db_name, role, workspace
            FROM user_workspace_index
            WHERE subject = $subject
              AND disabled_at = NONE
              AND workspace IN (SELECT VALUE id FROM workspace WHERE slug = $workspaceSlug)
            FETCH workspace;
          `,
          { subject, workspaceSlug: input.workspaceSlug },
        );

    const candidates = rowsFromQueryResult(result);
    if (onlyBoundRole && candidates.length !== 1) return { kind: "forbidden" };
    const row = candidates.find(
      (candidate) => candidate.subject === subject && rowToScope(candidate) !== null,
    );
    if (!row || row.workspace?.status !== "active" || (input.workspaceSlug && input.workspaceSlug !== row.workspace.slug)
          || (input.dbName && input.dbName !== row.db_name)) {
      return { kind: "forbidden" };
    }
    if (admin && (row.role !== "admin" || row.workspace.db_name !== input.dbName)) {
      return { kind: "forbidden" };
    }
    if (onlyBoundRole && (row.db_name !== input.dbName || row.workspace.db_name !== input.dbName || (row.role !== "admin" && row.role !== "participant"))) return { kind: "forbidden" };
    const scope = onlyBoundRole || (admin && allowReadOnly && (viewerPolicyEnabled(row.workspace.slug) || upgradeHeld(row)))
      ? await ticketScope(client, row, renewal)
      : (await isScopeEligible(client, row, admin)) ? rowToScope(row) : null;
    if (!scope) {
      return { kind: "forbidden" };
    }

    const targetClient = db ? await useInjectedDb(db, namespace, scope.db) : await getDbSession(scope.db, namespace);
    try {
      // participant ACCESS 按 $token.sub 查 user 并 RETURN 该记录；这里先确认它存在且可用，
      // 避免 AUTHENTICATE 走首次 CREATE 分支给管理员另造一条成员记录。
      const userResult = await targetClient.query(
        `SELECT id, subject, kind, disabled_at, is_admin FROM user WHERE kind = 'human' AND subject = $subject AND disabled_at = NONE;`,
        { subject },
      );
      const users = Array.isArray(userResult) && Array.isArray(userResult[0]) ? userResult[0] : [];
      const live = users.filter(
        (user: { id?: unknown; subject?: unknown; kind?: unknown; disabled_at?: unknown; is_admin?: unknown }) =>
          user.id !== undefined
          && user.id !== null
          && user.subject === subject
          && user.kind === "human"
          && (user.disabled_at === null || user.disabled_at === undefined),
      );
      // 只有确实读到了空结果，才告知成员已经失效；坏响应或重复记录是无法核验。
      if (onlyBoundRole === "startup" && (!Array.isArray(userResult) || !Array.isArray(userResult[0])
        || live.length !== users.length || live.length > 1)) return { kind: "forbidden" };
      if (live.length !== 1) return { kind: "member-missing" };
      if (onlyBoundRole && live[0]?.is_admin !== (row.role === "admin")) return { kind: "forbidden" };
      if (admin && live[0]?.is_admin !== true) return { kind: "forbidden" };
    } finally {
      if (db) {
        await useInjectedDb(client, namespace, SYSTEM_DATABASE);
      }
    }

    return { kind: "active", scope };
  }

  return {
    async getDefaultScope(input) {
      const client = await getSystemDb();
      const identity = identityFilter(input);
      if (await isExpiredTestSubjectForScope(client, input)) {
        return { kind: "login-denied", reason: "no-workspace" };
      }

      const result = await client.query(
        `
          SELECT db_name, role, last_selected_at, joined_at, workspace
          FROM user_workspace_index
          WHERE ${identity.sql} AND disabled_at = NONE
          FETCH workspace;
        `,
        identity.params,
      );
      const rows = rowsFromQueryResult(result);

      let scope: SurrealTokenScope | null = null;
      let unavailable = false;
      for (const row of rows
        .filter((candidate) => candidate.workspace?.status === "active")
        .sort(sortWorkspaceRows)) {
        try { scope = await ticketScope(client, row); }
        catch (error) {
          if (!(error instanceof HttpError) || error.code !== "workspace-state-unavailable") throw error;
          unavailable = true;
        }
        if (scope) break;
      }
      if (!scope && unavailable) throw new HttpError(503, "workspace-state-unavailable", "Workspace service is temporarily unavailable");

      const canCreateWorkspace = await hasSystemAdminRows(client);

      if (scope) {
        return { kind: "scope", scope, canCreateWorkspace };
      }

      // Creating a first workspace is an application capability, not a database role.
      if (canCreateWorkspace) {
        return { kind: "onboarding", canCreateWorkspace: true };
      }

      return { kind: "login-denied", reason: "no-workspace" };
    },

    async listWorkspaces(input) {
      const client = await getSystemDb();
      const identity = identityFilter(input);

      const result = await client.query(
        `
          SELECT subject, db_name, role, last_selected_at, joined_at, workspace
          FROM user_workspace_index
          WHERE ${identity.sql} AND disabled_at = NONE
          FETCH workspace;
        `,
        identity.params,
      );
      const rows = rowsFromQueryResult(result);

      const workspaces = rows
        .sort(sortWorkspaceRows)
        .map(rowToWorkspaceListItem)
        .filter((item): item is WorkspaceListItem => item !== null);

      const canCreate = await hasSystemAdminRows(client);

      return { workspaces, canCreate };
    },

    async switchWorkspace(input) {
      if (input.dbName !== undefined && !isWorkspaceScopeTarget(input.dbName)) return { kind: "forbidden" };
      const client = await getSystemDb();
      const identity = identityFilter(input);
      if (await isExpiredTestSubjectForScope(client, input)) {
        return { kind: "forbidden" };
      }
      const result = input.dbName
        ? await client.query(
            `
              SELECT id, subject, db_name, role, last_selected_at, joined_at, workspace, email
              FROM user_workspace_index
              WHERE ${identity.sql} AND disabled_at = NONE AND db_name = $dbName
              FETCH workspace;
            `,
            { ...identity.params, dbName: input.dbName },
          )
        : await client.query(
            `
              SELECT id, subject, db_name, role, last_selected_at, joined_at, workspace, email
              FROM user_workspace_index
              WHERE ${identity.sql}
                AND disabled_at = NONE
                AND workspace IN (SELECT VALUE id FROM workspace WHERE slug = $workspaceSlug)
              FETCH workspace;
            `,
            { ...identity.params, workspaceSlug: input.workspaceSlug },
          );

      const rows = rowsFromQueryResult(result);
      const row = rows.find((candidate) => rowToScope(candidate) !== null);
      if (!row || row.workspace?.status !== "active" || (input.workspaceSlug && input.workspaceSlug !== row.workspace.slug)
          || (input.dbName && input.dbName !== row.db_name)) {
        return { kind: "forbidden" };
      }

      if (!(await ticketScope(client, row))) {
        return { kind: "forbidden" };
      }

      let membership = row.id;
      if (membership === undefined || membership === null) {
        return { kind: "drift" };
      }

      const scope = rowToScope(row);
      if (!scope) {
        return { kind: "forbidden" };
      }

      const targetClient = db ? await useInjectedDb(db, namespace, scope.db) : await getDbSession(scope.db, namespace);

      let correctedRole: "admin" | "participant" | null = null;

      try {
        // Query human users matching current subject or email
        const userQueryResult = await targetClient.query(
          `SELECT id, subject, email, is_admin, disabled_at FROM user WHERE kind = 'human' AND (subject = $subject OR email = $email);`,
          { subject: input.subject, email: row.email },
        );

        const workspaceUsers = Array.isArray(userQueryResult) ? userQueryResult[0] : [];
        if (!Array.isArray(workspaceUsers)) {
          return { kind: "drift" };
        }

        // Scenario A: Exact subject match
        const exactMatch = workspaceUsers.find((u: any) => u.subject === input.subject);

        if (exactMatch) {
          if (exactMatch.disabled_at != null) return { kind: "drift" };
          correctedRole = exactMatch.is_admin === true ? "admin" : "participant";
        } else {
          // Scenario B: Match by email and bind subject (if subject is empty)
          // 停用行绝不绑定——撤权语义优先：绑上停用行既不恢复访问（member-recheck
          // 仍按 disabled_at 拒绝），又污染登记，让「已停用」和「待激活」无法区分。
          const bindableMatch = input.emailVerified === true && workspaceUsers.find(
            (u: any) => u.email === row.email && (u.subject === null || u.subject === undefined || u.subject === "")
              && (u.disabled_at === null || u.disabled_at === undefined),
          );

          if (bindableMatch) {
            // Bind subject in target db
            await targetClient.query("UPDATE $user SET subject = $subject;", {
              user: bindableMatch.id,
              subject: input.subject,
            });

            // Adjust role if needed
            correctedRole = bindableMatch.is_admin === true ? "admin" : "participant";
          } else {
            // Scenario C: No user matches, or matches by email but already has a different subject bound
            return { kind: "drift" };
          }
        }
      } finally {
        if (db) {
          await useInjectedDb(client, namespace, SYSTEM_DATABASE);
        }
      }

      if (needsSubjectBind(row, input.subject)) {
        // 旧版本 re-add 会留下 disabled 的已绑定行和 active 的 NONE 行。
        // 先恢复原行，再禁用临时行，避免唯一索引冲突及后续重复列出工作区。
        const previousResult = await client.query(
          "SELECT id FROM user_workspace_index WHERE workspace = $workspace AND subject = $subject LIMIT 1;",
          { workspace: workspaceRecordId(row), subject: input.subject },
        );
        const previous = rowsFromQueryResult(previousResult)[0];
        if (previous?.id !== undefined && previous.id !== null && String(previous.id) !== String(membership)) {
          await client.query("UPDATE $membership SET disabled_at = time::now();", { membership });
          membership = previous.id;
          await client.query("UPDATE $membership SET disabled_at = NONE;", { membership });
        } else {
          await client.query("UPDATE $membership SET subject = $subject;", {
            membership,
            subject: input.subject,
          });
        }
      }

      if (correctedRole && row.role !== correctedRole) {
        await client.query("UPDATE $membership SET role = $role;", {
          membership,
          role: correctedRole,
        });
        scope.ac = correctedRole;
      }

      await client.query("UPDATE $membership SET last_selected_at = time::now();", {
        membership,
      });

      // Resolve the final role from the same trusted policy, including any
      // membership correction made while binding a pending invitation.
      if (viewerPolicyEnabled(row.workspace.slug) || upgradeHeld(row)) {
        const current = await ticketScope(client, { ...row, role: scope.ac });
        if (!current) return { kind: "forbidden" };
        return { kind: "switched", scope: current };
      }
      return { kind: "switched", scope };
    },

    async resolveCollaborationScope(input) {
      const result = await resolveLiveScope(input, false);
      if (result.kind !== "active") return result;
      return { kind: "participant", scope: { db: result.scope.db, ac: "participant" } };
    },

    async resolveRenewalScope(input) {
      // resolveLiveScope(_, false) 只读（纯 SELECT）且 scope 取成员真实角色。
      return await resolveLiveScope(input, false, "renewal");
    },

    async inspectPendingInvite(input) {
      const subject = input.subject.trim();
      const email = input.email?.trim();
      if (!subject || !email || input.emailVerified !== true || !input.workspaceSlug || !isWorkspaceScopeTarget(input.dbName)) {
        return "unverifiable";
      }
      const client = await getSystemDb();
      if (await isExpiredTestSubjectForScope(client, { subject })) return "unverifiable";
      // 不把客户端的 db/slug 或之前读到的 pending 标签当作凭据；此刻必须恰好只有自己的一条有效邀请。
      const result = await client.query(
        `SELECT id, subject, email, db_name, role, workspace FROM user_workspace_index
         WHERE db_name = $dbName AND disabled_at = NONE AND (subject = $subject OR (subject = NONE AND email = $email))
         LIMIT 2 FETCH workspace;`,
        { dbName: input.dbName, subject, email },
      );
      const rows = rowsFromQueryResult(result);
      const row = rows[0];
      if (rows.length !== 1 || !row || row.subject != null || row.email !== email ||
          row.db_name !== input.dbName || row.workspace?.slug !== input.workspaceSlug || !rowToScope(row) ||
          !(await isScopeEligible(client, row))) return "unverifiable";

      const target = db ? await useInjectedDb(db, namespace, input.dbName) : await getDbSession(input.dbName, namespace);
      try {
        const raw = await target.query(
          `SELECT id, subject, email, is_admin, disabled_at FROM user
           WHERE kind = 'human' AND (subject = $subject OR email = $email) LIMIT 2;`,
          { subject, email },
        );
        if (!Array.isArray(raw) || raw.length !== 1 || !Array.isArray(raw[0])) return "unverifiable";
        const users: unknown[] = raw[0];
        if (users.length === 0) return "member-missing";
        const person = users[0];
        if (users.length !== 1 || !person || typeof person !== "object" || !("id" in person) || person.id == null) {
          return "unverifiable";
        }
        const bound = "subject" in person ? person.subject : undefined;
        if (bound !== subject && !((bound == null || bound === "") && "email" in person && person.email === email)) {
          return "unverifiable";
        }
        if ("disabled_at" in person && person.disabled_at != null) return "member-missing";
        // 成员有效与角色能对齐才可显示「待加入」；此结论绝不能替代 switchWorkspace。
        return "is_admin" in person && person.is_admin === (row.role === "admin") ? "pending" : "unverifiable";
      } finally {
        if (db) await useInjectedDb(client, namespace, SYSTEM_DATABASE);
      }
    },

    async resolveStartupChoice(input) {
      // 作为 UI 列项与切库共用当前配额/只读资格，而不是续期专用的管理员写入阈值。
      return await resolveLiveScope(input, false, "startup");
    },

    async hasCurrentAdminScope(input) {
      return (await resolveLiveScope(input, true, undefined, input.allowReadOnly === true)).kind === "active";
    },
  };
}


/** 输入 subject 是已到期测试主体；email 路径不判（测试主体以 subject 为准）。 */
async function isExpiredTestSubjectForScope(
  client: { query(sql: string, params?: Record<string, unknown>): Promise<unknown> },
  input: { subject?: string; email?: string },
): Promise<boolean> {
  const subject = input.subject?.trim();
  if (!subject) return false;
  const result = await client.query(
    `SELECT expires_at FROM test_subject WHERE subject = $subject LIMIT 1;`,
    { subject },
  );
  const rows = (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []) as { expires_at?: string }[];
  const expiresAt = rows[0]?.expires_at;
  if (expiresAt === undefined) return false;
  return dateTimeTimestamp(expiresAt) <= Date.now();
}
