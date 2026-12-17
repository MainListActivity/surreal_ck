import { assertWorkspaceWritable } from "./workspace-write-access";
import { RecordId, StringRecordId } from "surrealdb";
import { z } from "zod";
import { env } from "../env";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { toStringRecordId } from "../db/surreal-values";
import type { HttpIdpAdminClient, IdpUser } from "../invitations/idp-admin-client";

export type MemberManagerClient = {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};

export type MemberManagerSessionFactory = (database: string, namespace: string) => Promise<MemberManagerClient>;

export type AddMemberInput = {
  callerSubject: string;
  slug: string;
  email: string;
  displayName?: string;
  isAdmin: boolean;
  /** test-kit 复制邀请专用：有凭证时 IdP 走显式测试开户入口，供到期 purge/禁用核对来源。 */
  idpCancellationToken?: string;
};

const addMemberResult = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("added"),
    activationUrl: z.string().nullable().optional(),
    accountState: z.enum(["new", "existing-provisioned", "existing-active"]).optional(),
    idpUserId: z.string().optional(),
  }),
  z.object({ kind: z.literal("forbidden") }),
  z.object({ kind: z.literal("workspace-not-found") }),
  z.object({ kind: z.literal("seat-limit-reached"), seatLimit: z.int(), memberCount: z.int() }),
  z.object({ kind: z.literal("idp-unavailable") }),
  z.object({ kind: z.literal("idp-user-disabled") }),
]);
export type AddMemberResult = z.infer<typeof addMemberResult>;

export type UpdateMemberRoleInput = {
  callerSubject: string;
  slug: string;
  userId: string;
  isAdmin: boolean;
};

export type UpdateMemberRoleResult =
  | { kind: "updated" }
  | { kind: "forbidden" }
  | { kind: "workspace-not-found" }
  | { kind: "member-not-found" };

export type RemoveMemberInput = {
  callerSubject: string;
  slug: string;
  userId: string;
};

export type RemoveMemberResult =
  | { kind: "removed" }
  | { kind: "forbidden" }
  | { kind: "workspace-not-found" }
  | { kind: "member-not-found" }
  | { kind: "idp-unavailable" };

export interface MemberManager {
  addMember(input: AddMemberInput): Promise<AddMemberResult>;
  updateMemberRole(input: UpdateMemberRoleInput): Promise<UpdateMemberRoleResult>;
  removeMember(input: RemoveMemberInput): Promise<RemoveMemberResult>;
}

type MemberInviteIdpClient = Pick<
  HttpIdpAdminClient,
  "ensureUser" | "findUserByEmail" | "reissueActivation" | "cancelProvisionedUser"
>;

export type MemberManagerOptions = {
  getDbSession?: MemberManagerSessionFactory;
  onAccessReduced?: (dbName: string, subject: string) => void;
  namespace?: string;
  idpAdminSource?: () => Promise<MemberInviteIdpClient | null>;
};

type PreparedInvitation = {
  user: IdpUser;
  activationUrl: string | null;
  accountState: "new" | "existing-provisioned" | "existing-active";
  subject: string | null;
  created: boolean;
  /** 仅本工作区发起/接续的 pending invitation 才记录；用于撤销，不能靠它升级成重签发权。 */
  idpUserId: string | null;
};

const SYSTEM_DATABASE = "_system";

async function defaultGetDbSession(database: string, namespace: string): Promise<MemberManagerClient> {
  return getRootDatabaseSession(database, namespace);
}

type WorkspaceRef = { workspaceId: StringRecordId; dbName: string };

function roleFor(isAdmin: boolean): "admin" | "participant" {
  return isAdmin ? "admin" : "participant";
}

export function createMemberManager(options: MemberManagerOptions = {}): MemberManager {
  const checkWritable = options.getDbSession ? undefined : assertWorkspaceWritable;
  const namespace = options.namespace ?? env.SURREAL_NS;
  const getDbSession = options.getDbSession ?? defaultGetDbSession;

  async function resolveWorkspace(systemDb: MemberManagerClient, slug: string): Promise<WorkspaceRef | null> {
    const result = await systemDb.query(
      "SELECT id, db_name, status FROM workspace WHERE slug = $slug LIMIT 1;",
      { slug },
    );
    const row = firstRow(result);
    if (!row || readString(row, "db_name") === null || readString(row, "status") !== "active") {
      return null;
    }
    const workspaceId = toStringRecordId(Reflect.get(row, "id"));
    if (!workspaceId) {
      return null;
    }
    return { workspaceId, dbName: readString(row, "db_name") as string };
  }

  async function callerIsAdmin(workspaceDb: MemberManagerClient, callerSubject: string): Promise<boolean> {
    const result = await workspaceDb.query(
      "SELECT is_admin FROM user WHERE kind = 'human' AND subject = $callerSubject AND disabled_at = NONE LIMIT 1;",
      { callerSubject },
    );
    const row = firstRow(result);
    return row !== null && Reflect.get(row, "is_admin") === true;
  }

  async function admissionPrecheck(systemDb: MemberManagerClient, workspace: WorkspaceRef, input: AddMemberInput) {
    const response = await systemDb.query(`
      LET $target = SELECT status, db_name FROM ONLY $workspace;
      LET $active = $target.status = "active" AND $target.db_name = $dbName;
      LET $seatLimit = fn::workspace_paid_seat_limit($workspace);
      USE DB $dbName;
      LET $admin = SELECT VALUE id FROM ONLY user
        WHERE kind = "human" AND subject = $callerSubject AND is_admin = true AND disabled_at = NONE LIMIT 1;
      LET $member = SELECT VALUE id FROM ONLY user
        WHERE email = $email AND kind = "human" AND disabled_at = NONE LIMIT 1;
      LET $memberCount = IF $active AND $admin != NONE AND $seatLimit != NONE AND $member = NONE {
        (SELECT VALUE count() FROM user WHERE kind = "human" AND disabled_at = NONE GROUP ALL)[0] ?? 0
      } ELSE { NONE };
      LET $result = IF !$active { { kind: "workspace-not-found" } }
        ELSE IF $admin = NONE { { kind: "forbidden" } }
        ELSE IF $memberCount != NONE AND $memberCount >= $seatLimit { { kind: "seat-limit-reached", seatLimit: $seatLimit, memberCount: $memberCount } }
        ELSE { { kind: "added" } };
      RETURN $result;
    `, {
      workspace: workspace.workspaceId,
      dbName: workspace.dbName,
      callerSubject: input.callerSubject,
      email: input.email,
    });
    return addMemberResult.parse(Array.isArray(response) ? response.find((result) => result?.kind) : undefined);
  }

  async function prepareInvitation(
    idp: MemberInviteIdpClient,
    input: AddMemberInput,
    trustedInvitationUserId: string | null,
  ): Promise<PreparedInvitation | { kind: "idp-user-disabled" }> {
    const existing = await idp.findUserByEmail(input.email);
    if (existing?.status === "disabled") return { kind: "idp-user-disabled" };
    if (existing?.status === "active") {
      return { user: existing, activationUrl: null, accountState: "existing-active", subject: existing.id, created: false, idpUserId: null };
    }
    if (existing?.status === "provisioned") {
      // 不能把别处已开通但未激活的账号的重签发链接交给任意 workspace admin：
      // 只有索引证明该 invitation 本来就是本工作区这次邀请链的一部分时才允许重签发。
      if (trustedInvitationUserId !== existing.id) {
        return { user: existing, activationUrl: null, accountState: "existing-provisioned", subject: null, created: false, idpUserId: null };
      }
      const reissued = await idp.reissueActivation(existing.id, { sendInvitation: true });
      if (!reissued.activationUrl) throw new Error("IdP reissue activation returned no activation_url");
      return { user: reissued.user, activationUrl: reissued.activationUrl, accountState: "existing-provisioned", subject: null, created: false, idpUserId: existing.id };
    }
    const ensured = await idp.ensureUser({
      email: input.email,
      displayName: input.displayName ?? input.email,
      sendInvitation: true,
      ...(input.idpCancellationToken ? { cancellationToken: input.idpCancellationToken } : {}),
    });
    if (ensured.activationUrl) {
      return { user: ensured.user, activationUrl: ensured.activationUrl, accountState: "new", subject: null, created: ensured.created, idpUserId: ensured.user.id };
    }
    if (ensured.user.status === "active") {
      return { user: ensured.user, activationUrl: null, accountState: "existing-active", subject: ensured.user.id, created: false, idpUserId: null };
    }
    if (ensured.user.status === "provisioned") {
      // ensure 的 409 幂等/并发复用与 findUserByEmail 发现既有用户同权：
      // 不是本调用新建、也不是本工作区既有邀请链时，不能重签发账号激活链接。
      if (!ensured.created && trustedInvitationUserId !== ensured.user.id) {
        return { user: ensured.user, activationUrl: null, accountState: "existing-provisioned", subject: null, created: false, idpUserId: null };
      }
      const reissued = await idp.reissueActivation(ensured.user.id, { sendInvitation: true });
      if (!reissued.activationUrl) throw new Error("IdP reissue activation returned no activation_url");
      return { user: reissued.user, activationUrl: reissued.activationUrl, accountState: "existing-provisioned", subject: null, created: false, idpUserId: ensured.user.id };
    }
    if (ensured.user.status === "disabled") return { kind: "idp-user-disabled" };
    throw new Error(`IdP user status unsupported: ${ensured.user.status}`);
  }

  async function readIndexMembership(systemDb: MemberManagerClient, workspace: WorkspaceRef, email: string) {
    const result = await systemDb.query(
      "SELECT subject, idp_user_id FROM user_workspace_index WHERE workspace = $workspace AND email = $email AND disabled_at = NONE LIMIT 1;",
      { workspace: workspace.workspaceId, email },
    );
    const row = firstRow(result);
    return row ? { subject: readString(row, "subject"), idpUserId: readString(row, "idp_user_id") } : null;
  }

  // 读目标 human member（by record id），用于 PATCH / DELETE 定位与回查 email。
  async function readTargetMember(
    workspaceDb: MemberManagerClient,
    userRecord: RecordId,
  ): Promise<{ email: string; subject: string | null; admin: boolean } | null> {
    const result = await workspaceDb.query(
      "SELECT email, kind, subject, is_admin FROM $userRecord WHERE kind = 'human';",
      { userRecord },
    );
    const row = firstRow(result);
    const email = row ? readString(row, "email") : null;
    return !row || email === null ? null : {
      email, subject: readString(row, "subject"), admin: row.is_admin === true,
    };
  }

  return {
    async addMember(input) {
      const systemDb = await getDbSession(SYSTEM_DATABASE, namespace);
      const workspace = await resolveWorkspace(systemDb, input.slug);
      if (!workspace) {
        return { kind: "workspace-not-found" };
      }

      const workspaceDb = await getDbSession(workspace.dbName, namespace);
      if (!(await callerIsAdmin(workspaceDb, input.callerSubject))) {
        return { kind: "forbidden" };
      }

      let prepared: PreparedInvitation | null = null;
      let idp: MemberInviteIdpClient | null = null;
      if (options.idpAdminSource) {
        // 先做只读席位预检，再做 IdP 副作用；最终事务仍负责消除并发竞态。
        const precheck = await admissionPrecheck(systemDb, workspace, input);
        if (precheck.kind !== "added") return precheck;
        idp = await options.idpAdminSource();
        if (!idp) return { kind: "idp-unavailable" };
        const membership = await readIndexMembership(systemDb, workspace, input.email);
        const invitation = await prepareInvitation(idp, input, membership?.idpUserId ?? null);
        if ("kind" in invitation) return invitation;
        prepared = invitation;
      }

      // SurrealDB 的 NONE/NULL 不能靠 JSON null 参数区分：optional subject/idp_user_id
      // 只在确有值时写入；pending invitation 继续靠 email 占位，激活后由 scope 绑定补 subject。
      const hasBoundSubject = prepared?.subject != null;
      const userSubjectInsert = hasBoundSubject ? ", subject: $subject" : "";
      const userSubjectUpdate = hasBoundSubject ? ", subject = $subject" : "";
      const indexSubjectInsert = hasBoundSubject ? ", subject: $subject" : "";
      const indexSubjectUpdate = hasBoundSubject ? ", subject = $subject" : "";
      const indexIdpUserInsert = prepared?.idpUserId ? ", idp_user_id: $idpUserId" : "";
      const indexIdpUserUpdate = prepared?.idpUserId ? ", idp_user_id = $idpUserId" : "";
      const displayName = input.displayName?.trim() ? input.displayName.trim() : input.email;
      // 留空表示不改名：新成员仍用 email 占位，既有成员不能在重邀时被 email 覆盖掉原显示名。
      const userDisplayNameUpdate = input.displayName?.trim() ? "display_name = $displayName, " : "";

      // USE 只改变本条 SQL 的作用域。计数、成员、索引与工作区写冲突在同一个事务内。
      await checkWritable?.(workspace.dbName);
      let response: unknown;
      try {
        response = await retryAtomicConflict(() => systemDb.query(`
        BEGIN TRANSACTION;
        LET $target = SELECT status, db_name FROM ONLY $workspace;
        LET $active = $target.status = "active" AND $target.db_name = $dbName;
        LET $seatLimit = fn::workspace_paid_seat_limit($workspace);
        USE DB $dbName;
        LET $admin = SELECT VALUE id FROM ONLY user
          WHERE kind = "human" AND subject = $callerSubject AND is_admin = true AND disabled_at = NONE LIMIT 1;
        LET $member = SELECT VALUE id FROM ONLY user
          WHERE email = $email AND kind = "human" AND disabled_at = NONE LIMIT 1;
        LET $memberCount = IF $active AND $admin != NONE AND $seatLimit != NONE AND $member = NONE {
          (SELECT VALUE count() FROM user WHERE kind = "human" AND disabled_at = NONE GROUP ALL)[0] ?? 0
        } ELSE { NONE };
        LET $result = IF !$active { { kind: "workspace-not-found" } }
          ELSE IF $admin = NONE { { kind: "forbidden" } }
          ELSE IF $memberCount != NONE AND $memberCount >= $seatLimit { { kind: "seat-limit-reached", seatLimit: $seatLimit, memberCount: $memberCount } }
          ELSE { { kind: "added" } };
        IF $result.kind = "added" {
          INSERT INTO user { email: $email, display_name: $displayName, kind: "human", is_admin: $isAdmin${userSubjectInsert} }
            ON DUPLICATE KEY UPDATE ${userDisplayNameUpdate}is_admin = $isAdmin, disabled_at = NONE${userSubjectUpdate} RETURN NONE;
        };
        USE DB _system;
        IF $result.kind = "added" {
          UPDATE $workspace SET member_admission_revision = (member_admission_revision ?? 0) + 1 RETURN NONE;
          -- 重新加入优先复活带 subject 的旧行，并停用历史重复占位行。
          LET $rows = SELECT id, subject FROM user_workspace_index WHERE workspace = $workspace AND email = $email;
          LET $membership = (array::find($rows, |$row| $row.subject != NONE) ?? $rows[0]).id;
          IF $membership != NONE {
            UPDATE user_workspace_index SET disabled_at = time::now()
              WHERE workspace = $workspace AND email = $email AND id != $membership AND disabled_at = NONE RETURN NONE;
            UPDATE $membership SET disabled_at = NONE, role = $role, db_name = $dbName${indexSubjectUpdate}${indexIdpUserUpdate} RETURN NONE;
          } ELSE {
            INSERT INTO user_workspace_index { email: $email, workspace: $workspace, db_name: $dbName, role: $role${indexSubjectInsert}${indexIdpUserInsert} } RETURN NONE;
          };
        };
        RETURN $result;
        COMMIT TRANSACTION; /* redact */
      `, {
        workspace: workspace.workspaceId,
        dbName: workspace.dbName,
        callerSubject: input.callerSubject,
        email: input.email,
        displayName,
        isAdmin: input.isAdmin,
        role: roleFor(input.isAdmin),
        ...(prepared?.subject ? { subject: prepared.subject } : {}),
        ...(prepared?.idpUserId ? { idpUserId: prepared.idpUserId } : {}),
      }), undefined, 5);
      } catch (error) {
        if (prepared?.created && idp) {
          // DB 写入未确认时不能交接链接；本次新建且未被任何工作区使用的 IdP 用户按 best effort 撤销。
          await idp.cancelProvisionedUser(prepared.user.id).catch(() => "not_provisioned");
        }
        throw error;
      }
      const stored = addMemberResult.parse(Array.isArray(response) ? response.find((result) => result?.kind) : undefined);
      if (stored.kind !== "added" && prepared?.created && idp) {
        // 并发席位/状态竞态在最终事务才显现；本次新建且未交接的 IdP 用户立即撤销。
        await idp.cancelProvisionedUser(prepared.user.id).catch(() => "not_provisioned");
      }
      if (stored.kind !== "added" || !prepared) return stored;
      return {
        ...stored,
        activationUrl: prepared.activationUrl,
        accountState: prepared.accountState,
        ...(prepared.idpUserId ? { idpUserId: prepared.idpUserId } : {}),
      };
    },

    async updateMemberRole(input) {
      const systemDb = await getDbSession(SYSTEM_DATABASE, namespace);
      const workspace = await resolveWorkspace(systemDb, input.slug);
      if (!workspace) {
        return { kind: "workspace-not-found" };
      }

      const workspaceDb = await getDbSession(workspace.dbName, namespace);
      if (!(await callerIsAdmin(workspaceDb, input.callerSubject))) {
        return { kind: "forbidden" };
      }

      const userRecord = new RecordId("user", input.userId);
      const target = await readTargetMember(workspaceDb, userRecord);
      if (!target) {
        return { kind: "member-not-found" };
      }

      const role = roleFor(input.isAdmin);

      // ws db user 是 DDL 权限真相源，先写它；再把 _system 索引 role 拉齐到同一值。
      await checkWritable?.(workspace.dbName);
      await workspaceDb.query("UPDATE $userRecord SET is_admin = $isAdmin;", {
        userRecord,
        isAdmin: input.isAdmin,
      });

      if (!input.isAdmin && target.admin && target.subject) {
        options.onAccessReduced?.(workspace.dbName, target.subject);
      }

      // index 行靠 (workspace, email) 关联（subject 可能为 NONE）。
      await systemDb.query(
        "UPDATE user_workspace_index SET role = $role WHERE workspace = $workspace AND email = $email;",
        { role, workspace: workspace.workspaceId, email: target.email },
      );

      return { kind: "updated" };
    },

    async removeMember(input) {
      const systemDb = await getDbSession(SYSTEM_DATABASE, namespace);
      const workspace = await resolveWorkspace(systemDb, input.slug);
      if (!workspace) {
        return { kind: "workspace-not-found" };
      }

      const workspaceDb = await getDbSession(workspace.dbName, namespace);
      if (!(await callerIsAdmin(workspaceDb, input.callerSubject))) {
        return { kind: "forbidden" };
      }

      const userRecord = new RecordId("user", input.userId);
      const target = await readTargetMember(workspaceDb, userRecord);
      if (!target) {
        return { kind: "member-not-found" };
      }

      if (options.idpAdminSource) {
        const membership = await readIndexMembership(systemDb, workspace, target.email);
        if (membership?.idpUserId && !membership.subject) {
          const idp = await options.idpAdminSource();
          if (!idp) return { kind: "idp-unavailable" };
          // 撤销先发生：already-active 会由 IdP 返回 invalid_state 并映射为 not_provisioned，
          // pending invitation 则被删除，一次性激活链接即刻失效。
          await idp.cancelProvisionedUser(membership.idpUserId);
        }
      }

      // 软移除：只写 disabled_at，保留 user record 让历史 office_* / workflow_run /
      // 业务记录的 $auth 归因不悬空。
      await checkWritable?.(workspace.dbName);
      await workspaceDb.query("UPDATE $userRecord SET disabled_at = time::now();", { userRecord });
      if (target.subject) options.onAccessReduced?.(workspace.dbName, target.subject);

      await systemDb.query(
        "UPDATE user_workspace_index SET disabled_at = time::now() WHERE workspace = $workspace AND email = $email;",
        { workspace: workspace.workspaceId, email: target.email },
      );

      return { kind: "removed" };
    },
  };
}

function firstRow(result: unknown): Record<string, unknown> | null {
  const rows = Array.isArray(result) ? result[0] : undefined;
  const row = Array.isArray(rows) ? rows[0] : undefined;
  return typeof row === "object" && row !== null ? (row as Record<string, unknown>) : null;
}

function readString(row: Record<string, unknown>, key: string): string | null {
  const value = Reflect.get(row, key);
  return typeof value === "string" ? value : null;
}
