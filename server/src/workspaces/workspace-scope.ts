import type { ListWorkspacesResponse, WorkspaceListItem } from "@surreal-ck/shared/dto";
import { getRootDatabaseSession, withRootDatabaseSessions } from "../db/root-connection";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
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
      displayName?: string;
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
  | { kind: "active"; scope: SurrealTokenScope; displayName?: string }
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
  resolveCollaborationScope(input: CollaborationScopeInput & { includeDisplayName?: true }): Promise<CollaborationScopeResult>;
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

function workspaceRecordId(row: WorkspaceIndexRow): unknown {
  return row.workspace?.id;
}

// 与原切库授权路径同样检查 active workspace、当前配额/只读状态，以及目标库真人身份。
// 外层读只用于定位和原有只读决策恢复；这里必须从同一事务重读，不能信任外层候选。
// 动态 USE 仅切到本事务已核验存在的库，拒绝路径留在 _system，不会隐式建空库。
function switchWorkspaceTransaction(identitySql: string): string {
  return `
    BEGIN TRANSACTION;
    LET $now = time::now();
    LET $ws = SELECT id, slug, db_name, status, upgrade_hold, desired_entitlement, applied_entitlement,
      desired_quota_projection, applied_quota_projection FROM ONLY $workspace;
    LET $fixture = SELECT expires_at FROM test_subject WHERE subject = $expirySubject LIMIT 1;
    LET $indices = SELECT id, subject, email, role FROM user_workspace_index
      WHERE workspace = $workspace AND db_name = $dbName AND disabled_at = NONE AND ${identitySql} LIMIT 3;
    LET $pending = $indices[WHERE subject = NONE];
    -- 遗留兼容：若同一个邀请同时已有绑定行，优先收敛临时行，不能产生第二条 active membership。
    LET $index = $pending[0] ?? $indices[0];
    LET $allowedTarget = $ws.status = "active" AND $ws.slug = $workspaceSlug AND $ws.db_name = $dbName
      AND ($fixture[0].expires_at = NONE OR $fixture[0].expires_at > $now)
      AND array::len($indices) > 0 AND array::len($indices) <= 2 AND array::len($pending) <= 1
      AND $index.role INSIDE ["admin", "participant"];
    LET $target = IF $allowedTarget AND (INFO FOR NS).databases[$dbName] != NONE { $dbName } ELSE { "_system" };
    USE DB $target;
    LET $people = IF $target = $dbName {
      SELECT id, subject, email, is_admin, disabled_at FROM user WHERE kind = 'human'
        AND (subject = $subject OR email = $index.email);
    } ELSE { [] };
    LET $exact = $people[WHERE subject = $subject][0];
    LET $bindable = $people[WHERE email = $index.email AND (subject = NONE OR subject = NULL OR subject = "")
      AND (disabled_at = NONE OR disabled_at = NULL)][0];
    LET $bindPerson = $exact = NONE AND $emailVerified AND $bindable != NONE;
    LET $person = IF $exact != NONE { $exact } ELSE IF $bindPerson { $bindable } ELSE { NONE };
    LET $activePerson = $person != NONE AND ($person.disabled_at = NONE OR $person.disabled_at = NULL);
    LET $role = IF $person.is_admin = true { "admin" } ELSE { "participant" };
    USE DB _system;
    LET $runtime = SELECT ledger_state, usage_trusted, last_native_audit_at, service_mode
      FROM workspace_quota_runtime WHERE workspace = $workspace LIMIT 2;
    LET $pointerReady = $ws.desired_entitlement != NONE AND $ws.desired_entitlement = $ws.applied_entitlement
      AND $ws.desired_quota_projection != NONE AND $ws.desired_quota_projection = $ws.applied_quota_projection;
    LET $healthy = array::len($runtime) = 1 AND $runtime[0].ledger_state = "ready" AND $runtime[0].usage_trusted = true
      AND $runtime[0].last_native_audit_at != NONE AND $runtime[0].last_native_audit_at >= $now - 1d;
    LET $held = $ws.upgrade_hold != NONE;
    LET $viewerRequired = $allowedTarget AND $activePerson AND $viewerEnabled AND !$held
      AND ($index.role = "admin" OR $role = "admin");
    ${workspaceViewerDecisionSql("$workspace", "$ws", "$runtime", "$now", "$viewerRequired")}
    LET $ordinaryRequired = (!$viewerEnabled AND !$held) OR $index.role != "admin" OR $role != "admin";
    LET $readState = IF $allowedTarget AND $activePerson AND $ordinaryRequired AND !$pointerReady AND $allowReadOnlyFallback {
      fn::hosted_workspace_write_state($workspace)
    } ELSE { NONE };
    LET $ordinaryAllowed = ($pointerReady AND $healthy) OR ($readState != NONE
      AND ($readState.read_only OR ($readState.hosted AND $ws.applied_entitlement.service_mode = "retention")));
    LET $initialAllowed = IF $index.role = "admin" AND $held { true }
      ELSE IF $index.role = "admin" AND $viewerEnabled { $viewerRole != NONE } ELSE { $ordinaryAllowed };
    LET $finalAllowed = IF $role = "admin" AND $held { true }
      ELSE IF $role = "admin" AND $viewerEnabled { $viewerRole != NONE } ELSE { $ordinaryAllowed };
    LET $previous = IF $index.subject != $subject {
      SELECT id, db_name FROM ONLY user_workspace_index WHERE workspace = $workspace AND subject = $subject LIMIT 1;
    } ELSE { NONE };
    LET $validPrevious = $previous = NONE OR $previous.db_name = $dbName;
    LET $outcome = IF !$allowedTarget { "forbidden" }
      ELSE IF $target != $dbName OR !$activePerson OR !$validPrevious { "drift" }
      ELSE IF $viewerRequired AND $viewerRole = NONE { "unavailable" }
      ELSE IF !$initialAllowed OR !$finalAllowed { "forbidden" } ELSE { "switched" };
    USE DB $target;
    IF $outcome = "switched" AND $bindPerson {
      LET $bound = UPDATE ONLY $person.id SET subject = $subject WHERE disabled_at = NONE
        AND (subject = NONE OR subject = NULL OR subject = "") RETURN VALUE id;
      IF $bound = NONE { THROW "workspace-switch-member-changed"; };
    };
    USE DB _system;
    IF $outcome = "switched" {
      IF $previous != NONE AND $previous.id != $index.id {
        LET $disabled = UPDATE ONLY $index.id SET disabled_at = $now WHERE disabled_at = NONE RETURN VALUE id;
        IF $disabled = NONE { THROW "workspace-switch-index-changed"; };
        LET $restored = UPDATE ONLY $previous.id SET disabled_at = NONE, role = $role, last_selected_at = $now
          WHERE subject = $subject RETURN VALUE id;
        IF $restored = NONE { THROW "workspace-switch-history-changed"; };
      } ELSE {
        LET $bound = UPDATE ONLY $index.id SET subject = $subject, role = $role, last_selected_at = $now
          WHERE disabled_at = NONE RETURN VALUE id;
        IF $bound = NONE { THROW "workspace-switch-index-changed"; };
      };
    };
    RETURN { kind: "workspace-switch", outcome: $outcome, role: $role,
      viewerPolicy: $role = "admin" AND ($viewerEnabled OR $held),
      readOnly: $role = "admin" AND ($held OR $viewerRole = "Viewer") };
    COMMIT TRANSACTION;
    /* redact */
  `;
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

  async function resolveLiveScope(input: CollaborationScopeInput, admin: boolean, onlyBoundRole?: "renewal" | "startup", allowReadOnly = false, includeName = false): Promise<LiveScopeResult> {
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

    let displayName: string | undefined;
    const targetClient = db ? await useInjectedDb(db, namespace, scope.db) : await getDbSession(scope.db, namespace);
    try {
      // participant ACCESS 按 $token.sub 查 user 并 RETURN 该记录；这里先确认它存在且可用，
      // 避免 AUTHENTICATE 走首次 CREATE 分支给管理员另造一条成员记录。
      const userResult = await targetClient.query(
        `SELECT id, subject, kind, disabled_at, is_admin${includeName ? ", display_name" : ""} FROM user WHERE kind = 'human' AND subject = $subject AND disabled_at = NONE;`,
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
      // Workspace defaults can be an email or subject. Never promote those to a media identity.
      const label = live[0]?.display_name;
      if (includeName && typeof label === "string" && label.trim() !== subject && !label.includes("@")) {
        displayName = label.trim().slice(0, 96);
      }
    } finally {
      if (db) {
        await useInjectedDb(client, namespace, SYSTEM_DATABASE);
      }
    }

    return { kind: "active", scope, ...(displayName ? { displayName } : {}) };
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
      if (!input.subject.trim() || (!input.dbName && !input.workspaceSlug)
        || (input.dbName !== undefined && !isWorkspaceScopeTarget(input.dbName))) return { kind: "forbidden" };
      // 只重试确认已经回滚的数据库事务。每次都重新确认入口和成员；
      // IdP 签票在调用方执行，不属于事务或重试。
      const attempt = async (client: Queryable): Promise<SwitchWorkspaceResult> => {
        const identity = identityFilter(input);
        if (await isExpiredTestSubjectForScope(client, input)) return { kind: "forbidden" };
        const result = await client.query(`
          SELECT id, subject, db_name, role, last_selected_at, joined_at, workspace, email
          FROM user_workspace_index
          WHERE ${identity.sql} AND disabled_at = NONE
            AND ($dbName = NONE OR db_name = $dbName)
            AND ($workspaceSlug = NONE OR workspace IN (SELECT VALUE id FROM workspace WHERE slug = $workspaceSlug))
          FETCH workspace;
        `, { ...identity.params, dbName: input.dbName, workspaceSlug: input.workspaceSlug });
        const row = rowsFromQueryResult(result).find(candidate => rowToScope(candidate) !== null);
        if (!row || row.workspace?.status !== "active" || (input.workspaceSlug && input.workspaceSlug !== row.workspace.slug)
          || (input.dbName && input.dbName !== row.db_name)) return { kind: "forbidden" };
        if (!(await ticketScope(client, row))) return { kind: "forbidden" };
        if (row.id == null || workspaceRecordId(row) == null) return { kind: "drift" };

        const verdict = await client.query(switchWorkspaceTransaction(identity.sql), {
          ...identity.params, expirySubject: input.subject.trim(), workspace: workspaceRecordId(row),
          dbName: row.db_name, workspaceSlug: row.workspace.slug,
          emailVerified: input.emailVerified === true, viewerEnabled: viewerPolicyEnabled(row.workspace.slug),
          allowReadOnlyFallback: !db && !options.getDbSession,
        });
        // 只有完整提交后带回的明确结果才允许签票；未知结果不当作成功。
        const decision = Array.isArray(verdict)
          ? verdict.find(value => value && typeof value === "object" && value.kind === "workspace-switch") : null;
        if (decision?.outcome === "forbidden" || decision?.outcome === "drift") return { kind: decision.outcome };
        if (decision?.outcome === "switched" && (decision.role === "admin" || decision.role === "participant")
          && typeof decision.viewerPolicy === "boolean" && typeof decision.readOnly === "boolean"
          && (!decision.readOnly || decision.viewerPolicy)
          && (decision.role === "admin" || (!decision.viewerPolicy && !decision.readOnly))) {
          const scope: SurrealTokenScope = { db: row.db_name as string, ac: decision.role };
          if (decision.viewerPolicy === true && scope.ac === "admin") {
            scope.viewerPolicy = true;
            if (decision.readOnly === true) scope.workspaceReadOnly = true;
          }
          return { kind: "switched", scope };
        }
        throw new HttpError(503, "workspace-state-unavailable", "Workspace service is temporarily unavailable");
      };
      return retryAtomicConflict(() => db || options.getDbSession
        ? getSystemDb().then(attempt)
        : withRootDatabaseSessions(get => get(SYSTEM_DATABASE, namespace).then(attempt)));
    },

    async resolveCollaborationScope(input) {
      const result = await resolveLiveScope(input, false, undefined, false, input.includeDisplayName);
      if (result.kind !== "active") return result;
      return { kind: "participant", scope: { db: result.scope.db, ac: "participant" },
        ...(result.displayName ? { displayName: result.displayName } : {}) };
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
