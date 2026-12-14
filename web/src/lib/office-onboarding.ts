import type { SurrealConn } from "./surreal";
import { recordIdString, toRecordId } from "./record-id";

/**
 * VO06 onboarding 编排模块：把「保存目标 → 导入/skip → 幂等 bootstrap →
 * 等待进度/首份报告 → 继续开岗分析师并派发分析任务」收敛成纯函数 + 窄 IO。
 *
 * 状态完全以 db 为真源（office_meta.import_state / office_task /
 * employee_trigger / office_report），浏览器不存本地步骤标记——刷新、
 * 断线重连、切换 workspace 后重进同一 db，读到的就是同一进度。
 *
 * 写入边界：goal/primary_contact/import_state/office_task 全部走 admin
 * 浏览器直连（schema PERMISSIONS 已约束 assigner = fn::current_user()、
 * primary_contact 只接受 human kind）；bootstrap / dispatch 两个动作走
 * 既有窄端点，浏览器不碰 employee_trigger。
 */

// ── 类型 ──────────────────────────────────────────────────────────────────

export type ImportState = "imported" | "skipped" | "failed";

export type OnboardingMeta = {
  goal: string;
  state: string;
  primaryContactId: string | null;
  importState: ImportState | null;
};

/** onboarding 阶段：由 db 行推导，不是可写状态。 */
export type OnboardingPhase = "meta" | "import" | "ready" | "active";

export type OnboardingState = {
  meta: OnboardingMeta | null;
  phase: OnboardingPhase;
  /** bootstrap 已生成的初始任务（存在即视为已开岗收敛过）。 */
  initialTaskId: string | null;
  /** 首份报告行 id；出现即首跑闭环完成。 */
  firstReportId: string | null;
};

export type ApiLike = {
  workspaces: {
    ":slug": {
      office: {
        bootstrap: {
          $post(input: { param: { slug: string } }): Promise<{
            ok: boolean;
            status: number;
            json(): Promise<unknown>;
          }>;
        };
        tasks: {
          ":taskId": {
            dispatch: {
              $post(input: {
                param: { slug: string; taskId: string };
                json?: { requestKey?: string };
              }): Promise<{
                ok: boolean;
                status: number;
                json(): Promise<unknown>;
              }>;
            };
          };
        };
      };
      employees: {
        $post(input: {
          param: { slug: string };
          json: { requestKey: string; displayName: string; roleKey?: string };
        }): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
      };
    };
  };
};

export type BootstrapOutcome =
  | { ok: true; employeeId: string; taskId: string | null }
  | { ok: false; message: string; missing?: string[] };

/** 卡顿时给用户看的根因分类（AC：区分模型/数据库/预算/员工状态）。 */
export type StallCause = "model" | "database" | "budget" | "employee" | "unknown";

export type StallDiagnosis = {
  cause: StallCause;
  /** 展示给用户的具体证据（触发错误/员工状态）。 */
  detail: string;
};

// ── 查询与阶段推导 ─────────────────────────────────────────────────────────

type MetaRow = Record<string, unknown>;
type IdRow = { id: unknown };

function asMeta(row: MetaRow | undefined): OnboardingMeta | null {
  if (!row) return null;
  const importState = row.import_state;
  return {
    goal: typeof row.goal === "string" ? row.goal : "",
    state: typeof row.state === "string" ? row.state : "pending",
    primaryContactId:
      recordIdString(row.primary_contact),
    importState:
      importState === "imported" || importState === "skipped" || importState === "failed"
        ? importState
        : null,
  };
}

export function derivePhase(
  meta: OnboardingMeta | null,
  initialTaskId: string | null,
): OnboardingPhase {
  if (meta?.state === "active" || initialTaskId) return "active";
  if (!meta || !meta.goal.trim() || !meta.primaryContactId) return "meta";
  if (meta.importState !== "imported" && meta.importState !== "skipped") return "import";
  return "ready";
}

/** 读 db 真源推导当前 onboarding 状态（刷新/重连后调它恢复）。 */
export async function loadOnboardingState(conn: SurrealConn): Promise<OnboardingState> {
  const metaRows = await conn.query<MetaRow>(
    "SELECT goal, state, primary_contact, import_state FROM office_meta:office;",
  );
  const meta = asMeta(metaRows[0]);
  const taskRows = await conn.query<IdRow>(
    "SELECT id FROM office_task:pm_initial;",
  );
  const initialTaskId =
    recordIdString(taskRows[0]?.id);
  const reportRows = await conn.query<IdRow>(
    "SELECT id FROM office_report LIMIT 1;",
  );
  const firstReportId =
    recordIdString(reportRows[0]?.id);
  return {
    meta,
    phase: derivePhase(meta, initialTaskId),
    initialTaskId,
    firstReportId,
  };
}

// ── 元数据写入（admin 直连） ────────────────────────────────────────────────

/**
 * 保存目标并把「第一位合法 primary_contact」登记为当前用户。
 * `primary_contact ?? fn::current_user()`：已存在的联系人在 UPSERT 下保留
 * （RHS 字段引用先评估旧值），刷新/重试/换管理员都不会静默换人。
 * state 只在 pending → onboarding 前进一步；active / onboarding 不回头。
 */
export async function saveOnboardingGoal(conn: SurrealConn, goal: string): Promise<void> {
  await conn.query(
    `UPSERT office_meta:office SET
       goal = $goal,
       primary_contact = primary_contact ?? fn::current_user(),
       state = IF state = "pending" THEN "onboarding" ELSE state END,
       updated_at = time::now();`,
    { goal: goal.trim() },
  );
}

/**
 * 导入决议：只能从「未决议 / 失败」推进到 imported / skipped / failed；
 * 已决议的行拒绝覆盖（WHERE 守卫）——skip 之后再点导入不会把 imported
 * 静默改回，反之亦然，保证 bootstrap 门禁读到的决议稳定。
 */
export async function resolveImport(
  conn: SurrealConn,
  state: ImportState,
): Promise<void> {
  await conn.query(
    `UPDATE office_meta:office SET
       import_state = $state,
       updated_at = time::now()
     WHERE import_state IS NONE OR import_state = "failed" OR import_state = $state;`,
    { state },
  );
}

// ── bootstrap / 投递 / 开岗（窄端点） ───────────────────────────────────────

/** 服务端统一错误体为 `{ error: { code, message } }`（middleware/error.ts）；兼容顶层 message。 */
function bodyMessage(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const nested = (body as { error?: { message?: unknown } }).error?.message;
  if (typeof nested === "string") return nested;
  const top = (body as { message?: unknown }).message;
  return typeof top === "string" ? top : "";
}

const RETRY_HINT = "已保存的目标与导入决议不受影响，可稍后重试";

/**
 * 把窄端点 HTTP 失败翻译成可恢复中文提示。405/404 且无业务 JSON 说明请求
 * 没打到 Hono（被静态站点接住）；5xx 是后端暂不可用；其余优先透传后端 message。
 */
export function officeRequestErrorMessage(status: number, body: unknown): string {
  const raw = bodyMessage(body);
  if ((status === 404 || status === 405) && !raw) {
    return `办公室服务暂时无法访问（HTTP ${status}）：请求未到达后端服务。${RETRY_HINT}；如持续出现请联系管理员检查部署路由`;
  }
  if (status >= 500) return `办公室服务暂时不可用（HTTP ${status}）${raw ? `：${raw}` : ""}。${RETRY_HINT}`;
  return raw || `请求失败（HTTP ${status}）。${RETRY_HINT}`;
}

export const OFFICE_NETWORK_ERROR = `网络异常，无法连接办公室服务。${RETRY_HINT}`;

type EndpointResponse = { ok: boolean; status: number; json(): Promise<unknown> };

/** 网络层异常（fetch 抛错）转成可恢复提示；登录过期等带 status 的错误继续上抛给登录流程。 */
async function send(request: () => Promise<EndpointResponse>): Promise<EndpointResponse | null> {
  try {
    return await request();
  } catch (cause) {
    if (cause instanceof Error && typeof (cause as { status?: unknown }).status === "number") throw cause;
    return null;
  }
}

/**
 * 从 `lib/api` 的 hono client 根取出 `/api` 段：服务端路由挂在
 * `/api/workspaces/:slug/office/*`，直接把根当 ApiLike 会丢掉 `/api` 前缀，
 * POST 落到 Pages 静态域得到 405。
 */
export function officeApiFrom(client: { api: unknown }): ApiLike {
  return client.api as ApiLike;
}

function missingFrom(body: unknown): string[] | undefined {
  const match = bodyMessage(body).match(/缺少 (.+)$/);
  return match ? match[1].split(/,\s*/) : undefined;
}

export async function submitBootstrap(api: ApiLike, slug: string): Promise<BootstrapOutcome> {
  const response = await send(() => api.workspaces[":slug"].office.bootstrap.$post({
    param: { slug },
  }));
  if (!response) return { ok: false, message: OFFICE_NETWORK_ERROR };
  if (response.ok) {
    const body = (await response.json().catch(() => null)) as {
      employeeId?: unknown;
      taskId?: unknown;
    } | null;
    return {
      ok: true,
      employeeId: typeof body?.employeeId === "string" ? body.employeeId : "",
      taskId: typeof body?.taskId === "string" ? body.taskId : null,
    };
  }
  const body = await response.json().catch(() => null);
  return {
    ok: false,
    message: officeRequestErrorMessage(response.status, body),
    missing: missingFrom(body),
  };
}

export async function dispatchTask(
  api: ApiLike,
  slug: string,
  taskId: string,
  requestKey?: string,
): Promise<{ ok: boolean; message?: string }> {
  const response = await send(() => api.workspaces[":slug"].office.tasks[":taskId"].dispatch.$post({
    param: { slug, taskId },
    ...(requestKey ? { json: { requestKey } } : {}),
  }));
  if (!response) return { ok: false, message: OFFICE_NETWORK_ERROR };
  if (response.ok) return { ok: true };
  const body = await response.json().catch(() => null);
  return { ok: false, message: officeRequestErrorMessage(response.status, body) };
}

export function generateRetryRequestKey(): string {
  const nonce = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
    : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `retry_${nonce}`;
}

/** 重试失败任务：每次点击生成新 requestKey，后端据此创建新 trigger 而不复活旧行。 */
export async function retryOfficeTask(
  api: ApiLike,
  slug: string,
  taskId: string,
  requestKey: string = generateRetryRequestKey(),
): Promise<{ ok: boolean; message?: string; requestKey: string }> {
  const outcome = await dispatchTask(api, slug, taskId, requestKey);
  return { ...outcome, requestKey };
}

// ── 结构化 DDL 提案表单预校验（与 shared/office-ddl.ts 同源约束） ──────────

export const OFFICE_DDL_FIELD_TYPES = [
  "string",
  "bool",
  "int",
  "float",
  "decimal",
  "datetime",
] as const;

export type OfficeDdlFieldType = (typeof OFFICE_DDL_FIELD_TYPES)[number];
export type OfficeDdlOpChoice = "none" | "define_field" | "define_table" | "define_index";

export type AnalysisDdlDraft = {
  op: OfficeDdlOpChoice;
  table?: string;
  field?: string;
  type?: OfficeDdlFieldType;
  index?: string;
  fields?: string[];
};

export type AnalysisBriefValidationError =
  | "table-invalid"
  | "ddl-table-invalid"
  | "ddl-field-invalid"
  | "ddl-field-reserved"
  | "ddl-type-invalid"
  | "ddl-index-invalid"
  | "ddl-index-fields-invalid";

export type AnalysisBriefResult =
  | { ok: true; brief: { analysis: { table: string; change?: Record<string, unknown> } } }
  | { ok: false; errorCode: AnalysisBriefValidationError };

const IDENT_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;
const ENT_TABLE_PATTERN = /^ent_[a-z0-9_]{1,59}$/;
const RESERVED_DDL_FIELDS = new Set(["id", "created_by", "created_at", "updated_at"]);

export function isValidDdlFieldName(value: string): "ok" | "invalid" | "reserved" {
  const trimmed = value.trim();
  if (!IDENT_PATTERN.test(trimmed)) return "invalid";
  if (RESERVED_DDL_FIELDS.has(trimmed)) return "reserved";
  return "ok";
}

/**
 * 组装并预校验分析任务 brief：只接受结构化 op/table/field/type/index/fields，
 * 绝不接受自由 JSON 或 DDL 文本。约束与 shared/src/office-ddl.ts 对齐。
 */
export function buildAnalysisBrief(input: {
  table: string;
  ddl?: AnalysisDdlDraft;
}): AnalysisBriefResult {
  const table = input.table.trim();
  if (!ENT_TABLE_PATTERN.test(table)) {
    return { ok: false, errorCode: "table-invalid" };
  }
  const ddl = input.ddl;
  if (!ddl || ddl.op === "none") {
    return { ok: true, brief: { analysis: { table } } };
  }
  const ddlTable = (ddl.table?.trim() || table);
  if (!ENT_TABLE_PATTERN.test(ddlTable)) {
    return { ok: false, errorCode: "ddl-table-invalid" };
  }
  if (ddl.op === "define_table") {
    return {
      ok: true,
      brief: { analysis: { table, change: { op: "define_table", table: ddlTable } } },
    };
  }
  if (ddl.op === "define_field") {
    const field = (ddl.field ?? "").trim();
    const fieldCheck = isValidDdlFieldName(field);
    if (fieldCheck === "invalid") return { ok: false, errorCode: "ddl-field-invalid" };
    if (fieldCheck === "reserved") return { ok: false, errorCode: "ddl-field-reserved" };
    if (!ddl.type || !(OFFICE_DDL_FIELD_TYPES as readonly string[]).includes(ddl.type)) {
      return { ok: false, errorCode: "ddl-type-invalid" };
    }
    return {
      ok: true,
      brief: {
        analysis: {
          table,
          change: { op: "define_field", table: ddlTable, field, type: ddl.type },
        },
      },
    };
  }
  const index = (ddl.index ?? "").trim();
  if (!IDENT_PATTERN.test(index)) {
    return { ok: false, errorCode: "ddl-index-invalid" };
  }
  const rawFields = (ddl.fields ?? []).map((item) => item.trim()).filter(Boolean);
  const uniqueFields = [...new Set(rawFields)].sort();
  if (uniqueFields.length < 1 || uniqueFields.length > 8) {
    return { ok: false, errorCode: "ddl-index-fields-invalid" };
  }
  for (const field of uniqueFields) {
    if (isValidDdlFieldName(field) !== "ok") {
      return { ok: false, errorCode: "ddl-index-fields-invalid" };
    }
  }
  return {
    ok: true,
    brief: {
      analysis: {
        table,
        change: { op: "define_index", table: ddlTable, index, fields: uniqueFields },
      },
    },
  };
}

/** office_role 种子只含 project-manager / data-analyst；onboarding 不暴露其他岗位。 */
export const ONBOARDING_ROLES = ["project-manager", "data-analyst"] as const;
export type OnboardingRole = (typeof ONBOARDING_ROLES)[number];

/** 与 PM 委派路径共用稳定 requestKey → 重复开岗收敛到同一员工行。 */
export function officeRoleRequestKey(role: OnboardingRole): string {
  return `office-role:${role}`;
}

export async function provisionOfficeEmployee(
  api: ApiLike,
  slug: string,
  role: OnboardingRole,
  displayName: string,
): Promise<{ ok: true; employeeId: string } | { ok: false; message: string }> {
  const response = await send(() => api.workspaces[":slug"].employees.$post({
    param: { slug },
    json: { requestKey: officeRoleRequestKey(role), displayName, roleKey: role },
  }));
  if (!response) return { ok: false, message: OFFICE_NETWORK_ERROR };
  if (response.ok) {
    const body = (await response.json().catch(() => null)) as {
      employee?: { id?: unknown };
    } | null;
    const id = body?.employee?.id == null ? "" : String(body.employee.id);
    return id ? { ok: true, employeeId: id } : { ok: false, message: "开岗响应缺少员工 id" };
  }
  const body = await response.json().catch(() => null);
  return { ok: false, message: officeRequestErrorMessage(response.status, body) };
}

// ── 分析任务创建（浏览器直连 + 幂等 id） ────────────────────────────────────

/** 与服务端 OFFICE_INITIAL_TASK_ID（office-domain.ts）对齐的确定性 id。 */
export const OFFICE_INITIAL_TASK_ID = "office_task:pm_initial";

function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * 管理员派发任务给员工的确定性 id：同一 (assignee, goal, brief) 永远映射到
 * 同一 record id；重复提交/刷新重建走到 INSERT ... ON DUPLICATE KEY UPDATE
 * 幂等收敛，brief 是 READONLY 故冲突分支只碰 updated_at。
 */
export function onboardingTaskId(
  assigneeId: string,
  goal: string,
  brief: Record<string, unknown>,
): string {
  return `office_task:utask_${fnv1a(`${assigneeId}|${goal}|${JSON.stringify(brief)}`)}`;
}

export async function createAssignedTask(
  conn: SurrealConn,
  input: {
    assigneeId: string;
    goal: string;
    brief?: Record<string, unknown>;
    parentId?: string | null;
  },
): Promise<string> {
  const brief = input.brief ?? {};
  const id = onboardingTaskId(input.assigneeId, input.goal, brief);
  // parent 是 option<record>：无父任务时必须写 NONE 而不是 NULL。
  // JS null 经 SDK 序列化为 SurrealQL NULL（与 NONE 不同值），会被
  // option<record<office_task>> 的 coercion 拒绝；省略键的语义在不同
  // 执行路径下不稳定，因此无父任务时显式写 NONE 字面量。
  const objectBody = input.parentId
    ? `{
       id: $id,
       goal: $goal,
       assigner: fn::current_user(),
       assignee: $assignee,
       brief: $brief,
       depth: $depth,
       parent: $parent
     }`
    : `{
       id: $id,
       goal: $goal,
       assigner: fn::current_user(),
       assignee: $assignee,
       brief: $brief,
       depth: $depth,
       parent: NONE
     }`;
  const bindings: Record<string, unknown> = {
    id: toRecordId(id),
    goal: input.goal,
    assignee: toRecordId(input.assigneeId),
    brief,
    depth: input.parentId ? 1 : 0,
  };
  if (input.parentId) bindings.parent = toRecordId(input.parentId);
  const [rows] = await conn.query<IdRow[]>(
    `INSERT INTO office_task [${objectBody}] ON DUPLICATE KEY UPDATE updated_at = time::now()
     RETURN id;`,
    bindings,
  );
  const created = Array.isArray(rows) ? rows[0] : rows;
  return recordIdString(created?.id) ?? id;
}

// ── 停滞诊断 ────────────────────────────────────────────────────────────────

type TriggerRow = { status?: unknown; error_message?: unknown; attempts?: unknown };
type EmployeeRow = { virtual_profile?: { status?: unknown } };

const STALL_PATTERNS: Array<[StallCause, RegExp]> = [
  // 顺序即优先级：错误串可能同时含 "model ... timed out"，先归模型再归数据库。
  ["budget", /budget|quota|预算|额度/i],
  ["employee", /signin|session|credential|inactive|paused|retired|未激活/i],
  ["model", /model|provider|openai|anthropic|llm|completion/i],
  ["database", /socket|network|connect|database|timed? ?out|超时/i],
];

/**
 * 由 employee_trigger + assignee 员工行推导停滞根因。
 * 触发行不存在/仍在跑 → 员工状态定因；trigger 失败 → 错误文本归类。
 */
export function diagnoseStall(input: {
  trigger?: { status: string; errorMessage: string | null } | null;
  employeeStatus?: string | null;
  elapsedMs: number;
}): StallDiagnosis | null {
  const { trigger, employeeStatus, elapsedMs } = input;
  if (trigger?.status === "completed") return null;
  if (employeeStatus && employeeStatus !== "active" && employeeStatus !== "provisioning") {
    return { cause: "employee", detail: `员工状态 ${employeeStatus}` };
  }
  const error = trigger?.errorMessage ?? "";
  if (!error && trigger && trigger.status !== "failed") {
    // 触发在排队/运行中：排程层问题归"员工"（runtime 未拾取），其余不足以定因。
    return elapsedMs > 0 ? { cause: "employee", detail: `触发仍在 ${trigger.status}` } : null;
  }
  if (!error) return null;
  for (const [cause, pattern] of STALL_PATTERNS) {
    if (pattern.test(error)) return { cause, detail: error };
  }
  return { cause: "unknown", detail: error };
}

/** 读 bootstrap 触发与员工行供 diagnoseStall 使用（admin 可读 employee_trigger）。 */
export async function loadBootstrapTrigger(conn: SurrealConn): Promise<{
  status: string;
  errorMessage: string | null;
} | null> {
  const rows = await conn.query<TriggerRow>(
    `SELECT status, error_message FROM employee_trigger
     WHERE idempotency_key = "office-bootstrap" LIMIT 1;`,
  );
  const row = rows[0];
  if (!row) return null;
  return {
    status: typeof row.status === "string" ? row.status : "unknown",
    errorMessage: typeof row.error_message === "string" ? row.error_message : null,
  };
}

export async function loadEmployeeStatus(
  conn: SurrealConn,
  employeeId: string,
): Promise<string | null> {
  const rows = await conn.query<EmployeeRow>(
    "SELECT virtual_profile.status AS vs FROM user WHERE id = $id;",
    { id: toRecordId(employeeId) },
  );
  const status = rows[0]?.virtual_profile?.status;
  return typeof status === "string" ? status : null;
}

/** 按岗位查第一位虚拟员工的状态（bootstrap 的 PM 就是 role_key=project-manager）。 */
export async function loadEmployeeStatusByRole(
  conn: SurrealConn,
  roleKey: OnboardingRole,
): Promise<string | null> {
  const rows = await conn.query<{ vs?: unknown }>(
    `SELECT virtual_profile.status AS vs FROM user
     WHERE kind = "virtual" AND virtual_profile.role_key = $role LIMIT 1;`,
    { role: roleKey },
  );
  const status = rows[0]?.vs;
  return typeof status === "string" ? status : null;
}

export const STALL_CAUSE_LABELS: Record<StallCause, string> = {
  model: "模型",
  database: "数据库",
  budget: "预算/限额",
  employee: "员工状态",
  unknown: "未知原因",
};
