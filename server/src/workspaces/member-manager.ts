import { assertWorkspaceWritable } from "./workspace-write-access";
import { RecordId, StringRecordId } from "surrealdb";
import { z } from "zod";
import { env } from "../env";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { probeServerFeatures, type ServerFeatures } from "../db/server-features";
import { toStringRecordId } from "../db/surreal-values";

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
};

const addMemberResult = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("added") }),
  z.object({ kind: z.literal("forbidden") }),
  z.object({ kind: z.literal("workspace-not-found") }),
  z.object({ kind: z.literal("seat-limit-reached"), seatLimit: z.int(), memberCount: z.int() }),
]);
export type AddMemberResult = z.infer<typeof addMemberResult>;

export type UpdateMemberRoleInput = {
  callerSubject: string;
  slug: string;
  userId: string;
  isAdmin: boolean;
};

export type UpdateMemberRoleResult =
  | { kind: "updated"; forcedDisconnect: boolean }
  | { kind: "forbidden" }
  | { kind: "workspace-not-found" }
  | { kind: "member-not-found" };

export type RemoveMemberInput = {
  callerSubject: string;
  slug: string;
  userId: string;
};

export type RemoveMemberResult =
  | { kind: "removed"; forcedDisconnect: boolean }
  | { kind: "forbidden" }
  | { kind: "workspace-not-found" }
  | { kind: "member-not-found" };

export interface MemberManager {
  addMember(input: AddMemberInput): Promise<AddMemberResult>;
  updateMemberRole(input: UpdateMemberRoleInput): Promise<UpdateMemberRoleResult>;
  removeMember(input: RemoveMemberInput): Promise<RemoveMemberResult>;
}

export type MemberManagerOptions = {
  getDbSession?: MemberManagerSessionFactory;
  namespace?: string;
  /** 数据库节点功能探测（测试注入）；默认读 fork 的 /_internal/features。 */
  getFeatures?: () => Promise<ServerFeatures>;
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
  const getFeatures = options.getFeatures ?? probeServerFeatures;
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

  // 读目标 human member（by record id），用于 PATCH / DELETE 定位与回查 email/subject。
  async function readTargetMember(
    workspaceDb: MemberManagerClient,
    userRecord: RecordId,
  ): Promise<{ email: string; subject: string | null } | null> {
    const result = await workspaceDb.query(
      "SELECT email, subject, kind FROM $userRecord WHERE kind = 'human';",
      { userRecord },
    );
    const row = firstRow(result);
    const email = row ? readString(row, "email") : null;
    if (email === null || row === null) return null;
    return { email, subject: readString(row, "subject") };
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

      // USE 只改变本条 SQL 的作用域。计数、成员、索引与工作区写冲突在同一个事务内。
      await checkWritable?.(workspace.dbName);
      const response = await retryAtomicConflict(() => systemDb.query(`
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
          INSERT INTO user { email: $email, display_name: $displayName, kind: "human", is_admin: $isAdmin }
            ON DUPLICATE KEY UPDATE display_name = $displayName, is_admin = $isAdmin, disabled_at = NONE RETURN NONE;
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
            UPDATE $membership SET disabled_at = NONE, role = $role, db_name = $dbName RETURN NONE;
          } ELSE {
            INSERT INTO user_workspace_index { email: $email, workspace: $workspace, db_name: $dbName, role: $role } RETURN NONE;
          };
        };
        RETURN $result;
        COMMIT TRANSACTION; /* redact */
      `, {
        workspace: workspace.workspaceId,
        dbName: workspace.dbName,
        callerSubject: input.callerSubject,
        email: input.email,
        displayName: input.displayName ?? input.email,
        isAdmin: input.isAdmin,
        role: roleFor(input.isAdmin),
      }), undefined, 5);
      return addMemberResult.parse(Array.isArray(response) ? response.find((result) => result?.kind) : undefined);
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
      // 降级在同一事务内撤销 admin JWT 主体——只在执行该事务的节点声明支持撤权时；
      // 旧版 fork（e9593fb/d60 回退、蓝绿旧侧）没有该函数，事务会整体失败，
      // 此时走不含撤权的旧流程并在结果里标明未强制断开。
      await checkWritable?.(workspace.dbName);
      const features = await getFeatures();
      const demote = !input.isAdmin && target.subject !== null && features.authRevocation;
      await workspaceDb.query(
        demote
          ? `BEGIN TRANSACTION;
             UPDATE $userRecord SET is_admin = $isAdmin RETURN NONE;
             auth::revoke_subject("admin", $subject);
             COMMIT TRANSACTION;`
          : "UPDATE $userRecord SET is_admin = $isAdmin;",
        demote
          ? { userRecord, isAdmin: input.isAdmin, subject: target.subject }
          : { userRecord, isAdmin: input.isAdmin },
      );

      // index 行靠 (workspace, email) 关联（subject 可能为 NONE）。
      await systemDb.query(
        "UPDATE user_workspace_index SET role = $role WHERE workspace = $workspace AND email = $email;",
        { role, workspace: workspace.workspaceId, email: target.email },
      );

      return { kind: "updated", forcedDisconnect: demote };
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

      // 软移除：只写 disabled_at，保留 user record 让历史 office_* / workflow_run /
      // 业务记录的 $auth 归因不悬空。撤权与停用同一事务：participant 记录主体与
      // admin JWT 主体一起撤销，既有会话/LIVE 由 fork 在提交后数秒内关闭，
      // 撤权时间之前的票据不能再认证。subject 缺失的历史占位行只撤记录主体。
      await checkWritable?.(workspace.dbName);
      const features = await getFeatures();
      const forcedDisconnect = features.authRevocation;
      if (forcedDisconnect) {
        const revokeSubject = target.subject !== null
          ? `\n             auth::revoke_subject("admin", $subject);`
          : "";
        await workspaceDb.query(
          `BEGIN TRANSACTION;
             UPDATE $userRecord SET disabled_at = time::now() RETURN NONE;
             auth::revoke_record($userRecord);${revokeSubject}
             COMMIT TRANSACTION;`,
          revokeSubject
            ? { userRecord, subject: target.subject }
            : { userRecord },
        );
      } else {
        await workspaceDb.query(
          "UPDATE $userRecord SET disabled_at = time::now();",
          { userRecord },
        );
      }

      await systemDb.query(
        "UPDATE user_workspace_index SET disabled_at = time::now() WHERE workspace = $workspace AND email = $email;",
        { workspace: workspace.workspaceId, email: target.email },
      );

      return { kind: "removed", forcedDisconnect };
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
