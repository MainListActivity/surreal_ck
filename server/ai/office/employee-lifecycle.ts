import { createHash } from "node:crypto";
import { StringRecordId } from "surrealdb";
import type { EmployeeRuntime } from "./employee-runtime";

/**
 * 虚拟员工生命周期服务（VER02）：管理员驱动的幂等 create / pause / resume / retire。
 *
 * 身份模型约束（不可违背）：
 * - user 记录的全部写入走**调用者 admin 会话**（authenticate(rawToken) 出来的
 *   admin JWT access）；root 只碰 _system workspace 索引和 employee_credential
 *   及其退休收据（两个表均 PERMISSIONS NONE，任何 access 都够不到）。
 * - 幂等：requestKey 决定员工身份（subject / record id / email 全部由
 *   sha256(db:key) 派生），超时重试或并发重放收敛到同一条记录。user 先建但
 *   virtual_profile.status 留空，凭证写成功后才置 active——半途失败留下的是
 *   "无法 SIGNIN 且可安全重试"的中间态，不会出现看似 active 却登不进去的员工。
 * - RecordId 只在数据库边界用 StringRecordId 包裹，record 字段绝不传裸字符串。
 * - secret / token / root 凭证不出现在返回值与日志里。
 * - 同一员工的生命周期操作在进程内串行化，并发 pause/resume/retire 不交错。
 */

type Queryable = {
  query<R extends unknown[] = unknown[]>(sql: string, params?: Record<string, unknown>): PromiseLike<R>;
};

/** 调用者会话在一次生命周期操作内用完即关，不留悬挂 WS 连接。 */
type ClosableQueryable = Queryable & { close?(): Promise<unknown> };

export type EmployeeView = {
  id: string;
  subject: string;
  displayName: string | null;
  roleKey: string | null;
  /** provisioning = user 记录已建但凭证/激活未完成（可安全重试的中间态）。 */
  status: "provisioning" | "active" | "paused" | "retired";
};

export type EmployeeLifecycleResult =
  | { kind: "ok"; employee: EmployeeView; created: boolean; credentialsExpireBy?: string }
  | { kind: "caller-denied" }
  | { kind: "workspace-not-found" }
  | { kind: "employee-not-found" }
  | { kind: "not-employee" }
  | { kind: "role-not-found" }
  | { kind: "invalid-transition"; status: EmployeeView["status"] }
  | { kind: "employee-id-invalid" }
  | { kind: "retirement-unverified" };

export type EmployeeLifecycleDeps = {
  /** _system root 会话：slug → db_name 解析（root 唯一的读职责）。 */
  resolveWorkspace(slug: string): Promise<{ dbName: string } | null>;
  /** 用调用者 OIDC rawToken authenticate 出目标 db 的会话（生产实现 = createCallerSession）。 */
  callerSession(database: string, rawToken: string): Promise<ClosableQueryable>;
  /** 目标 workspace root 会话：employee_credential 读写。 */
  rootSession(database: string): Promise<Queryable>;
  runtime: Pick<EmployeeRuntime, "register" | "close">;
  generateSecret?: () => string;
  now?: () => Date;
  /** employee access 会话时长（秒），退休时报告剩余有效窗口。 */
  sessionTtlSeconds?: number;
};

const DEFAULT_SESSION_TTL_SECONDS = 3600;
const EMPLOYEE_KEY_PATTERN = /^[a-z][a-z0-9_]{0,62}$/i;

function employeeIdentity(database: string, requestKey: string): {
  recordKey: string;
  recordId: string;
  credentialKey: string;
  subject: string;
  email: string;
} {
  const hash = createHash("sha256").update(`${database}${requestKey}`).digest("hex").slice(0, 24);
  return {
    recordKey: `ve_${hash}`,
    recordId: `user:ve_${hash}`,
    credentialKey: `cred_${hash}`,
    subject: `ve-${hash}`,
    email: `ve-${hash}@virtual.local`,
  };
}

type EmployeeRow = {
  id?: unknown;
  subject?: unknown;
  display_name?: unknown;
  status?: unknown;
  role_key?: unknown;
  kind?: unknown;
  retirement_id?: unknown;
  retirement_source?: unknown;
  disabled_at?: unknown;
};



function view(row: EmployeeRow): EmployeeView {
  const status = row.status;
  return {
    id: String(row.id),
    subject: typeof row.subject === "string" ? row.subject : "",
    displayName: typeof row.display_name === "string" ? row.display_name : null,
    roleKey: typeof row.role_key === "string" ? row.role_key : null,
    status:
      status === "active" || status === "paused" || status === "retired"
        ? status
        : "provisioning",
  };
}

const EMPLOYEE_SELECT = `SELECT id, subject, display_name, kind,
  virtual_profile.status AS status, virtual_profile.role_key AS role_key,
  virtual_profile.retirement_id AS retirement_id, virtual_profile.retirement_source AS retirement_source, disabled_at
  FROM $employee LIMIT 1;`;

export function createEmployeeLifecycle(deps: EmployeeLifecycleDeps) {
  const generateSecret = deps.generateSecret ?? (() => `${crypto.randomUUID()}${crypto.randomUUID()}`);
  const sessionTtlSeconds = deps.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
  const inflight = new Map<string, Promise<unknown>>();

  function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (inflight.get(key) ?? Promise.resolve()).then(work);
    const tracked = next.catch(() => undefined);
    inflight.set(key, tracked);
    return next.finally(() => {
      if (inflight.get(key) === tracked) inflight.delete(key);
    });
  }

  function employeeRecordId(raw: string): StringRecordId | null {
    const key = raw.startsWith("user:") ? raw.slice(5) : raw;
    if (!EMPLOYEE_KEY_PATTERN.test(key)) return null;
    return new StringRecordId(`user:${key}`);
  }

  /** 正常开通路径读凭证；退休流程只读独立收据元数据。 */
  async function readCredential(
    database: string,
    employee: StringRecordId,
  ): Promise<{ secret: string; rotatedAt: Date | null } | null> {
    const root = await deps.rootSession(database);
    const [rows] = await root.query<[{ secret?: unknown; rotated_at?: unknown }[]]>(
      "SELECT secret, rotated_at FROM employee_credential WHERE employee = $employee LIMIT 1;",
      { employee },
    );
    const row = rows?.[0];
    if (!row || typeof row.secret !== "string" || !row.secret) return null;
    return {
      secret: row.secret,
      rotatedAt: row.rotated_at ? new Date(String(row.rotated_at)) : null,
    };
  }

  /**
   * 保证凭证存在并返回库内当前 secret。
   * employee_credential 有 employee 唯一索引：确定性 id + ON DUPLICATE KEY UPDATE
   * 让并发/重试收敛到同一行；写后回读胜出值，调用方永远用库里最新的 secret。
   */
  async function ensureCredential(
    database: string,
    employee: StringRecordId,
    credentialKey: string,
  ): Promise<{ secret: string; rotatedAt: Date | null }> {
    const root = await deps.rootSession(database);
    const receipt = retirementReceiptId(employee);
    const [finished] = await root.query<[{id?:unknown}[]]>("SELECT id FROM $receipt LIMIT 1;", {receipt});
    if (finished?.length) throw new Error("employee-retired");
    const existing = await readCredential(database, employee);
    if (existing) return existing;
    // The receipt and the deterministic credential record are point-fenced on both sides
    // of the first-open/retire race. No source-state or user writes use the root session.
    await root.query(
      `BEGIN TRANSACTION;
       LET $finished = SELECT * FROM ONLY $receipt FOR UPDATE;
       IF $finished != NONE { THROW 'employee-retired'; };
       INSERT INTO employee_credential {
         id: $credential, employee: $employee, secret: $secret, created_at: time::now()
       } ON DUPLICATE KEY UPDATE employee = $employee RETURN NONE;
       COMMIT TRANSACTION;`,
      {
        receipt,
        credential: new StringRecordId(`employee_credential:${credentialKey}`),
        employee,
        secret: generateSecret(),
      },
    );
    const stored = await readCredential(database, employee);
    if (!stored) throw new Error("employee-credential-write-failed");
    return stored;
  }

  async function readEmployee(admin: Queryable, employee: StringRecordId): Promise<EmployeeRow | null> {
    const [rows] = await admin.query<[EmployeeRow[]]>(EMPLOYEE_SELECT, { employee });
    return rows?.[0] ?? null;
  }

  /** credentialKey 与 provision 派生保持一致：ve_<hash> → cred_<hash>；其它 id 用原名。 */
  function credentialKeyFor(employeeKey: string): string {
    return employeeKey.startsWith("ve_") ? `cred_${employeeKey.slice(3)}` : `cred_${employeeKey}`;
  }

  type RetirementSource = "provisioning" | "active" | "paused";
  type RetirementProof = { retirementId: string; source: RetirementSource };
  type RetirementReceipt = { outcome: "rotated" | "absent"; verifiedAt: string };

  function retirementReceiptId(employee: StringRecordId): StringRecordId {
    return new StringRecordId(`employee_retirement_receipt:${String(employee).slice(5)}`);
  }

  function retirementProof(row: EmployeeRow): RetirementProof | null {
    const source=row.retirement_source;
    if(row.status!=="retired" || typeof row.retirement_id!=="string" || !row.retirement_id || !row.disabled_at ||
      (source!=="provisioning" && source!=="active" && source!=="paused")) return null;
    return {retirementId:row.retirement_id,source};
  }

  async function retirementReceipt(root: Queryable, employee: StringRecordId, proof: RetirementProof): Promise<RetirementReceipt | null> {
    const [rows]=await root.query<[Record<string,unknown>[]]>(
      "SELECT employee, retirement_id, source, outcome, verified_at FROM $receipt LIMIT 1;",
      {receipt:retirementReceiptId(employee)});
    if(!Array.isArray(rows) || rows.length>1) throw new Error("employee-retirement-receipt-unconfirmed");
    if(!rows.length) return null;
    const row=rows[0]!;
    const verifiedAt=new Date(String(row.verified_at));
    if(String(row.employee)!==String(employee) || row.retirement_id!==proof.retirementId || row.source!==proof.source ||
        (row.outcome!=="rotated" && !(row.outcome==="absent" && proof.source==="provisioning")) || !Number.isFinite(verifiedAt.getTime()))
      throw new Error("employee-retirement-receipt-unconfirmed");
    return {outcome:row.outcome,verifiedAt:verifiedAt.toISOString()};
  }

  async function finishRetirement(database: string, employee: StringRecordId, proof: RetirementProof): Promise<RetirementReceipt | null> {
    const root=await deps.rootSession(database);
    const previous=await retirementReceipt(root,employee,proof);
    if (previous?.outcome === "absent") {
      // An absence receipt cannot attest to a credential created after retirement.
      // Read metadata only. Never rotate or rewrite evidence on this replay.
      const [existing] = await root.query<[{ id: unknown }[]]>(
        "SELECT id FROM employee_credential WHERE employee = $employee LIMIT 1;", { employee });
      return Array.isArray(existing) && existing.length === 0 ? previous : null;
    }
    if (previous) return previous;
    const [credentials]=await root.query<[{id?:unknown}[]]>(
      "SELECT id FROM employee_credential WHERE employee = $employee LIMIT 2;", {employee});
    if(!Array.isArray(credentials) || credentials.length>1) throw new Error("employee-retirement-credential-unconfirmed");
    const expected=credentials.length;
    if(!expected && proof.source!=="provisioning") return null;
    const receipt=retirementReceiptId(employee);
    const credential=new StringRecordId(`employee_credential:${credentialKeyFor(String(employee).slice(5))}`);
    // The transaction commits the rotation and its causal receipt together. A normal
    // first-open insert uses the inverse point fence on the receipt; locking the known
    // credential key even when absent prevents recording a stale zero-credential outcome.
    await root.query(`BEGIN TRANSACTION;
      LET $finished=SELECT * FROM ONLY $receipt FOR UPDATE;
      IF $finished!=NONE { THROW 'employee-retirement-receipt-already-exists'; };
      LET $credentialKey=SELECT VALUE id FROM ONLY $credential FOR UPDATE;
      LET $current=SELECT id FROM employee_credential WHERE employee=$employee LIMIT 2;
      IF array::len($current)!=$expected { THROW 'employee-retirement-credential-changed'; };
      LET $at=time::now();
      IF $expected=1 {
        LET $changed=(UPDATE employee_credential SET secret=$replacement,rotated_at=$at WHERE employee=$employee RETURN id);
        IF array::len($changed)!=1 { THROW 'employee-retirement-credential-changed'; };
      };
      CREATE $receipt CONTENT {employee:$employee,retirement_id:$retirementId,source:$source,
        outcome:IF $expected=1 THEN 'rotated' ELSE 'absent' END,verified_at:$at} RETURN NONE;
      COMMIT TRANSACTION;`, {receipt,credential,employee,...proof,expected,...(expected?{replacement:generateSecret()}:{})});
    // A lost or failed response is never reported as success. A later request reads
    // the actual receipt first; it does not repeat a committed rotation.
    const completed=await retirementReceipt(root,employee,proof);
    if(!completed) throw new Error("employee-retirement-receipt-unconfirmed");
    return completed;
  }

  async function provision(input: {
    slug: string;
    callerToken: string;
    requestKey: string;
    displayName?: string;
    roleKey?: string;
    /** 受限 PM 开岗路径：归属由员工会话 + schema 校验，不传入真人会话。 */
    supervisor?: string;
  }): Promise<EmployeeLifecycleResult> {
    const workspace = await deps.resolveWorkspace(input.slug);
    if (!workspace) return { kind: "workspace-not-found" };
    const database = workspace.dbName;
    const identity = employeeIdentity(database, input.requestKey);
    const employee = new StringRecordId(identity.recordId);

    return serialized(`${database}::${identity.recordId}`, async () => {
      let admin: ClosableQueryable;
      try {
        admin = await deps.callerSession(database, input.callerToken);
      } catch {
        return { kind: "caller-denied" };
      }
      try {

      let role: StringRecordId | null = null;
      if (input.roleKey) {
        const [roleRows] = await admin.query<[{ id?: unknown }[]]>(
          "SELECT id FROM office_role WHERE key = $key LIMIT 1;",
          { key: input.roleKey },
        );
      if (!roleRows?.[0]?.id) return { kind: "role-not-found" };
      role = new StringRecordId(String(roleRows[0].id));
      }

      let row = await readEmployee(admin, employee);
      let created = false;
      if (!row) {
        try {
          // 先建记录但 status 留空：凭证写成功前无法 SIGNIN，半途失败可安全重试。
          // option 字段不能绑 JS null——引擎把 null 当 NULL 而非 NONE，类型强转
          // 直接拒收（"Expected none | record<…> but found NULL"）；无岗位时整段省略。
          const virtualProfile = input.roleKey && role
            ? { role_key: input.roleKey, role, ...(input.supervisor ? { supervisor: new StringRecordId(input.supervisor) } : {}) }
            : {};
          await admin.query(
            `CREATE ${identity.recordId} CONTENT {
              email: $email, subject: $subject, kind: "virtual", is_admin: false,
              display_name: $displayName,
              virtual_profile: $virtualProfile
            };`,
            {
              email: identity.email,
              subject: identity.subject,
              displayName: input.displayName ?? "虚拟员工",
              virtualProfile,
            },
          );
          created = true;
        } catch {
          // 并发创建撞 id / 唯一索引：回读已存在记录，收敛到同一员工。
          console.warn("[employee-lifecycle] create returned error, re-reading", {
            employeeId: identity.recordId,
            code: "employee-create-retry",
          });
        }
        row ??= await readEmployee(admin, employee);
        if (!row) throw new Error("employee-create-failed");
      }
      if (row.kind !== "virtual") return { kind: "not-employee" };
      let current = view(row);
      if (current.status === "retired") return { kind: "ok", employee: current, created };

      const credential = await ensureCredential(database, employee, identity.credentialKey);

      // status 留空 = 上次供给半途失败：补激活。paused / retired 是有意状态，不擅自复活。
      if (current.status === "provisioning") {
        await admin.query(
          `UPDATE $employee SET
            virtual_profile.status = "active",
            virtual_profile.last_active_at = time::now()
            WHERE virtual_profile.status = NONE AND virtual_profile.retirement_id = NONE;`,
          { employee },
        );
        const latest=await readEmployee(admin,employee);
        if(!latest) return {kind:"employee-not-found"};
        current=view(latest);
      }

      if (current.status === "active") {
        const latest=await readEmployee(admin,employee);
        if(!latest) return {kind:"employee-not-found"};
        current=view(latest);
      }
      if (current.status === "active") {
        await deps.runtime.register({
          database,
          employeeId: identity.recordId,
          subject: current.subject || identity.subject,
          secret: credential.secret,
        }, { activate: true });
      }
      return { kind: "ok", employee: current, created };
      } finally {
        await admin.close?.().catch(() => undefined);
      }
    });
  }

  type Transition = "pause" | "resume" | "retire";

  async function transit(
    slug: string,
    rawEmployeeId: string,
    callerToken: string,
    action: Transition,
  ): Promise<EmployeeLifecycleResult> {
    const workspace = await deps.resolveWorkspace(slug);
    if (!workspace) return { kind: "workspace-not-found" };
    const database = workspace.dbName;
    const employee = employeeRecordId(rawEmployeeId);
    if (!employee) return { kind: "employee-id-invalid" };
    const employeeId = String(employee);

    return serialized(`${database}::${employeeId}`, async () => {
      let admin: ClosableQueryable;
      try {
        admin = await deps.callerSession(database, callerToken);
      } catch {
        return { kind: "caller-denied" };
      }
      let row: EmployeeRow | null;
      try {
      row = await readEmployee(admin, employee);
      if (!row) return { kind: "employee-not-found" };
      if (row.kind !== "virtual") return { kind: "not-employee" };
      const current = view(row);

      // 合法源状态集；同态重放幂等返回，非法迁移（如复活 retired）拒绝。
      const legal: Record<Transition, ReadonlyArray<EmployeeView["status"]>> = {
        pause: ["active", "paused"],
        resume: ["paused", "active"],
        retire: ["provisioning", "active", "paused", "retired"],
      };
      if (!legal[action].includes(current.status)) {
        return { kind: "invalid-transition", status: current.status };
      }

      if (action === "pause") {
        if (current.status === "active") {
          await admin.query(`UPDATE $employee SET virtual_profile.status = "paused"
            WHERE virtual_profile.status = "active" AND virtual_profile.retirement_id = NONE;`, { employee });
          const latest=await readEmployee(admin,employee);
          if(!latest) return {kind:"employee-not-found"};
          if(view(latest).status!=="paused") return {kind:"invalid-transition",status:view(latest).status};
        }
        await deps.runtime.close(database, employeeId, { deactivate: true });
        return { kind: "ok", employee: { ...current, status: "paused" }, created: false };
      }

      if (action === "resume") {
        if (current.status === "paused") {
          const credential = await ensureCredential(
            database,
            employee,
            credentialKeyFor(employeeId.slice(5)),
          );
          await admin.query(
            `UPDATE $employee SET virtual_profile.status = "active", virtual_profile.last_active_at = time::now()
              WHERE virtual_profile.status = "paused" AND virtual_profile.retirement_id = NONE;`,
            { employee },
          );
          const latest=await readEmployee(admin,employee);
          if(!latest) return {kind:"employee-not-found"};
          if(view(latest).status!=="active") return {kind:"invalid-transition",status:view(latest).status};
          await deps.runtime.register({
            database,
            employeeId,
            subject: current.subject,
            secret: credential.secret,
          }, { activate: true });
        }
        return { kind: "ok", employee: { ...current, status: "active" }, created: false };
      }

      // The first transition records the exact source and a non-secret causal id in
      // the existing admin session. A concurrent or replayed request cannot replace it.
      if(current.status!=="retired") {
        await admin.query(`UPDATE $employee SET virtual_profile.status="retired",
          virtual_profile.retirement_id=$retirementId,virtual_profile.retirement_source=$source,
          disabled_at=disabled_at ?? time::now()
          WHERE kind="virtual" AND virtual_profile.status=$expected AND virtual_profile.retirement_id=NONE;`,
          {employee,retirementId:crypto.randomUUID(),source:current.status,...(current.status!=="provisioning"?{expected:current.status}:{})});
      }
      const retired=await readEmployee(admin,employee);
      if(!retired) return {kind:"employee-not-found"};
      if(view(retired).status!=="retired") return {kind:"invalid-transition",status:view(retired).status};
      const proof=retirementProof(retired);
      // Legacy retired rows carry no causal proof, even if a general rotated_at exists.
      if(!proof) return {kind:"retirement-unverified"};
      const receipt=await finishRetirement(database,employee,proof);
      if(!receipt) return {kind:"retirement-unverified"};
      // Closing local runtime state is safe to repeat across process restarts. It is
      // still a required step before this request may report success.
      await deps.runtime.close(database,employeeId,{forgetSecret:true});
      return {kind:"ok",employee:view(retired),created:false,
        ...(receipt.outcome==="rotated"?{credentialsExpireBy:new Date(new Date(receipt.verifiedAt).getTime()+sessionTtlSeconds*1000).toISOString()}:{})};
      } finally {
        await admin.close?.().catch(() => undefined);
      }
    });
  }

  return {
    provision,
    pause: (slug: string, employeeId: string, callerToken: string) =>
      transit(slug, employeeId, callerToken, "pause"),
    resume: (slug: string, employeeId: string, callerToken: string) =>
      transit(slug, employeeId, callerToken, "resume"),
    retire: (slug: string, employeeId: string, callerToken: string) =>
      transit(slug, employeeId, callerToken, "retire"),
  };
}

export type EmployeeLifecycle = ReturnType<typeof createEmployeeLifecycle>;
