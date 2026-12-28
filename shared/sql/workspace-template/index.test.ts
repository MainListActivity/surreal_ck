import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadTemplateScripts, WORKSPACE_TEMPLATE_VERSION } from "@surreal-ck/shared/workspace-template";

const temporaryMigrationDirectories: string[] = [];

async function createMigrationDirectory(files: Record<string, string>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "surreal-ck-workspace-template-"));
  temporaryMigrationDirectories.push(directory);

  await Promise.all(Object.entries(files).map(([name, sql]) => writeFile(join(directory, name), sql, "utf8")));
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryMigrationDirectories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("workspace template scripts", () => {
  test("自动发现合法编号的 SurQL 增量并严格按版本加载", async () => {
    const migrationsDir = await createMigrationDirectory({
      "002-second.surql": "-- second fixture",
      "001-first.surql": "-- first fixture",
    });

    const scripts = await loadTemplateScripts({ migrationsDir });

    expect(scripts).toEqual([
      { version: 1, name: "001-first.surql", sql: "-- first fixture" },
      { version: 2, name: "002-second.surql", sql: "-- second fixture" },
    ]);
  });

  test("重复迁移版本会在加载任何脚本前给出明确错误", async () => {
    const migrationsDir = await createMigrationDirectory({
      "001-first.surql": "-- first fixture",
      "001-duplicate.surql": "-- duplicate fixture",
    });

    await expect(loadTemplateScripts({ migrationsDir })).rejects.toThrow(
      "workspace template migration version 001 is duplicated",
    );
  });

  test("迁移版本断档会在加载任何脚本前指出缺失版本", async () => {
    const migrationsDir = await createMigrationDirectory({
      "001-first.surql": "-- first fixture",
      "003-third.surql": "-- third fixture",
    });

    await expect(loadTemplateScripts({ migrationsDir })).rejects.toThrow(
      "workspace template migration version 002 is missing",
    );
  });

  test("非法 SurQL 文件名会在加载任何脚本前给出明确错误", async () => {
    const migrationsDir = await createMigrationDirectory({
      "001-first.surql": "-- first fixture",
      "2-invalid.surql": "-- invalid fixture",
    });

    await expect(loadTemplateScripts({ migrationsDir })).rejects.toThrow(
      "invalid workspace template migration filename: 2-invalid.surql",
    );
  });

  test("模板包 schema 增量保留旧 column_defs，并新增可容纳稳定表 key、名称、字段与列别名的 sheet_defs", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "012-workbook-template-package.surql");

    expect(migration).toBeDefined();
    expect(migration?.sql).toMatch(
      /DEFINE FIELD IF NOT EXISTS sheet_defs ON TABLE workbook_template TYPE array<object>\s+DEFAULT \[\]/,
    );
    expect(migration?.sql).not.toMatch(/REMOVE FIELD\s+column_defs/i);
  });

  test("跨数据表引用增量为模板字段声明受约束的目标数据表 key", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "013-template-cross-sheet-reference.surql");

    expect(migration).toBeDefined();
    expect(migration?.sql).toMatch(
      /DEFINE FIELD IF NOT EXISTS sheet_defs\.\*\.column_defs\.\*\.reference_sheet_key ON TABLE workbook_template TYPE option<string>/,
    );
    expect(migration?.sql).toContain("string::len($value) <= 64");
  });

  test("模板样例数据增量约束稳定记录 key，并允许每条记录携带字段值", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "014-template-sample-data.surql");

    expect(migration).toBeDefined();
    expect(migration?.sql).toMatch(
      /DEFINE FIELD IF NOT EXISTS sheet_defs\.\*\.sample_records ON TABLE workbook_template TYPE option<array<object>>/,
    );
    expect(migration?.sql).toContain("sheet_defs.*.sample_records.*.key");
    expect(migration?.sql).toContain("sheet_defs.*.sample_records.*.values");
  });

  test("默认仪表盘增量把结构化页面声明加入 workbook_template", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "015-template-default-dashboard.surql");

    expect(migration?.version).toBe(15);
    expect(migration?.sql).toContain("default_dashboard");
    expect(migration?.sql).toContain("default_dashboard.widgets");
  });

  test("模板检查规则增量保存版本化受限声明并扩展体检问题分类", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.version === 26);
    expect(migration?.sql).toContain("check_rules ON TABLE workbook_template");
    expect(migration?.sql).toContain("check_rules.version");
    expect(migration?.sql).toContain("check_rules.rules");
    expect(migration?.sql).toContain('"duplicate_candidate"');
    expect(migration?.sql).toContain('"reference_unverifiable"');
    expect(migration?.sql).not.toMatch(/\b(?:EXECUTE|FUNCTION|QUERY)\b/i);
  });

  test("问题修正增量定义处理状态和只追加幂等审计事件", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.version === 27);
    expect(migration?.sql).toContain('"pending_review"');
    expect(migration?.sql).toContain("data_check_finding_event SCHEMAFULL");
    expect(migration?.sql).toContain("FOR update, delete NONE");
    expect(migration?.sql).toContain("data_check_finding_event_idempotency_unique");
    expect(migration?.sql).toContain("actor ON TABLE data_check_finding_event");
  });

  test("真人派单增量支持多问题、活动指针、复核权限和幂等事件", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.version === 28);
    expect(migration?.sql).toContain("finding_assignment SCHEMAFULL");
    expect(migration?.sql).toContain("findings ON TABLE finding_assignment TYPE array<record<data_check_finding>>");
    expect(migration?.sql).toContain("active_assignment ON TABLE data_check_finding");
    expect(migration?.sql).toContain("finding_assignment_event_idempotency_unique");
    expect(migration?.sql).toContain("reviewer = fn::current_user()");
  });

  test("业务记录更新证据迁移由运行时安全展开动态表事件", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.version === 29);
    expect(migration?.sql).toContain("record-update-activity-runtime-materialization-required");
  });

  test("模板快捷任务增量保存任务声明，并让实例化数据表保留稳定模板 key", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "016-template-quick-tasks.surql");

    expect(migration?.version).toBe(16);
    expect(migration?.sql).toContain("quick_tasks");
    expect(migration?.sql).toContain("quick_tasks.*.task_text");
    expect(migration?.sql).toContain("quick_tasks.*.sheet_keys");
    expect(migration?.sql).toContain("quick_tasks.*.risk");
    expect(migration?.sql).toContain("template_sheet_key ON TABLE sheet");
  });

  test("默认目录的迁移版本由实际最高脚本推导，无需维护 TypeScript 清单", async () => {
    const scripts = await loadTemplateScripts();

    expect(scripts.map((script) => script.version)).toEqual(
      Array.from({ length: scripts.length }, (_, index) => index + 1),
    );
    expect(scripts.every((script) => script.name.startsWith(String(script.version).padStart(3, "0") + "-"))).toBe(
      true,
    );
    expect(WORKSPACE_TEMPLATE_VERSION).toBe(scripts.at(-1)?.version);
  });

  test("回收站字段回填与 workbook 索引分属两个提交迁移", async () => {
    const scripts = await loadTemplateScripts();
    const fields = scripts.find((script) => script.version === 106);
    const index = scripts.find((script) => script.version === 107);
    expect(fields?.sql).toContain("MIGRATE EXISTING ROWS AS lifecycle_revision_106 USING 0");
    expect(fields?.sql).not.toContain("workbook_lifecycle ON TABLE workbook");
    expect(index?.sql).toContain("workbook_lifecycle ON TABLE workbook COLUMNS lifecycle");
  });

  test("案件显示元数据迁移紧接托管工作区只读迁移", async () => {
    const scripts = await loadTemplateScripts();
    expect(scripts.slice(89, 93).map(({ name }) => name)).toEqual([
      "090-roster-meeting-poll-matter-type.surql",
      "091-roster-meeting-voting-basis-case-claims.surql",
      "092-hosted-workspace-read-only.surql",
      "093-casework-display-metadata.surql",
    ]);
  });

  test("093：既有行漂移修复先于任何显示名 UPDATE", async () => {
    // 生产证据：016 之前写入的 workbook_template 行缺少 quick_tasks 等后加字段，
    // SurrealDB 对 UPDATE 做全行类型强制，按 NONE 校验失败导致迁移中止、发布桥接无法启动。
    const scripts = await loadTemplateScripts();
    const sql = scripts.find((script) => script.name === "093-casework-display-metadata.surql")?.sql ?? "";
    const repair = sql.indexOf("quick_tasks = quick_tasks ?? []");
    const firstDisplayUpdate = sql.indexOf('label_en = label_en ?? "Bankruptcy claims management"');
    expect(repair).toBeGreaterThan(-1);
    expect(firstDisplayUpdate).toBeGreaterThan(-1);
    expect(repair).toBeLessThan(firstDisplayUpdate);
    expect(sql).toContain("sheet_defs = sheet_defs ?? []");
    expect(sql).toContain("builtin = builtin ?? false");
    expect(sql).toContain("sort_order = sort_order ?? 0");
  });

  test("闭会回执迁移限定会议网关，并读取已归档的个人计票状态", async () => {
    const migration = (await loadTemplateScripts()).find(({ name }) => name === "096-roster-receipt-tally.surql");
    expect(migration?.version).toBe(96);
    expect(migration?.sql).toContain("PERMISSIONS WHERE fn::is_roster_meeting_gateway()");
    expect(migration?.sql).toContain("status = 'closed' AND archived_at != NONE");
    expect(migration?.sql).toContain("AND subject = $subject");
  });

  test("通用 workspace schema 不包含垂直模板数据播种", async () => {
    const scripts = await loadTemplateScripts();

    expect(scripts.some((script) => script.sql.includes("INSERT INTO workbook_template"))).toBe(false);
  });

  test("OIP-18 风险提醒 schema 以每日运行和提醒唯一索引保证幂等，并仅允许 employee 创建", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "019-daily-claims-risk-reminder.surql");

    expect(migration?.version).toBe(19);
    const sql = migration?.sql ?? "";
    expect(sql).toContain("risk_reminders_enabled ON TABLE workbook TYPE bool DEFAULT false");
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS risk_check_run SCHEMAFULL/);
    expect(sql).toMatch(/DEFINE INDEX IF NOT EXISTS \w+ ON TABLE risk_check_run COLUMNS check_date UNIQUE/);
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS user_notification SCHEMAFULL CHANGEFEED 7d/);
    expect(sql).toMatch(/FOR create WHERE \$auth\.kind = "virtual"/);
    expect(sql).toMatch(/DEFINE INDEX IF NOT EXISTS \w+ ON TABLE user_notification COLUMNS dedupe_key UNIQUE/);
    expect(sql).toContain("matched_fields ON TABLE user_notification TYPE object FLEXIBLE");
    expect(sql).toContain("rule ON TABLE user_notification TYPE string");
    expect(sql).toContain("checked_at ON TABLE user_notification TYPE datetime");
  });

  test("资源配额增量定义三个递增套餐、工作区绑定和数据表级计量闸门", async () => {
    const scripts = await loadTemplateScripts();
    const quota = scripts.find((script) => script.name === "020-resource-quota.surql");

    expect(quota?.version).toBe(20);
    const sql = quota?.sql ?? "";
    expect(sql).toContain("resource_quota_plan:plus");
    expect(sql).toContain("resource_quota_plan:pro");
    expect(sql).toContain("resource_quota_plan:max");
    expect(sql).toContain("workspace_resource_quota:current");
    expect(sql).toContain("max_sheets");
    expect(sql).toContain("max_fields_per_sheet");
    expect(sql).toContain("max_records_per_sheet");
    expect(sql).toContain("DEFINE EVENT OVERWRITE resource_quota_guard ON TABLE sheet");
    expect(sql).toContain('"quota-sheets-exceeded"');
    expect(sql).toContain('"quota-fields-exceeded"');
  });

  test("deferred cleanup migration is a harmless runtime-materialization marker", async () => {
    const scripts = await loadTemplateScripts();
    const cleanup = scripts.find((script) => script.name === "021-legacy-quota-cleanup.surql");

    expect(cleanup?.version).toBe(21);
    const sql = cleanup?.sql ?? "";
    expect(sql).toContain(
      'RETURN "legacy-quota-cleanup-runtime-materialization-required"',
    );
    expect(sql).not.toContain("REMOVE EVENT IF EXISTS");
    expect(sql).not.toContain("REMOVE TABLE");
  });

  test("运营导入批次增量保存可恢复状态、逐表结果和幂等逐行回执", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "023-import-batch-recovery.surql");

    expect(migration?.version).toBe(23);
    const sql = migration?.sql ?? "";
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS import_batch SCHEMAFULL CHANGEFEED 7d");
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS import_batch_sheet SCHEMAFULL");
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS import_batch_row SCHEMAFULL");
    expect(sql).toContain('"processing", "completed", "partial_failure", "failed", "outcome_unknown"');
    expect(sql).toContain("target_record ON TABLE import_batch_row TYPE option<record>");
    expect(sql).toContain("mappings.* ON TABLE import_batch_sheet TYPE object FLEXIBLE");
    expect(sql).toContain("ALTER FIELD mappings.* ON TABLE import_batch_sheet FLEXIBLE");
    expect(sql).toContain(
      "DEFINE INDEX IF NOT EXISTS import_batch_row_source_unique ON TABLE import_batch_row COLUMNS batch, sheet_name, source_row_number UNIQUE",
    );
    expect(sql).toContain("DEFAULT fn::current_user()");
    expect(sql).not.toContain("source_file");
  });

  test("导入撤销增量保留目标版本戳、终态与不可删除的审计回执", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "024-import-batch-undo.surql");
    expect(migration).toBeDefined();
    const sql = migration!.sql;
    expect(sql).toContain("target_updated_at ON TABLE import_batch_row TYPE option<datetime>");
    expect(sql).toContain('"outcome_unknown", "undone"');
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS import_batch_undo SCHEMAFULL");
    expect(sql).toContain("FOR update, delete NONE");
    expect(sql).toContain("import_batch_undo_batch_unique ON TABLE import_batch_undo COLUMNS batch UNIQUE");
  });

  test("数据体检增量持久运行范围、终态和跨重扫稳定问题身份", async () => {
    const scripts = await loadTemplateScripts();
    const sql = scripts.find((script) => script.name === "025-data-check-findings.surql")?.sql ?? "";
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS data_check_run SCHEMAFULL CHANGEFEED 7d");
    expect(sql).toContain('"processing", "completed", "partial", "failed", "cancelled"');
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS data_check_finding SCHEMAFULL CHANGEFEED 7d");
    expect(sql).toContain("run_history ON TABLE data_check_finding TYPE array<record<data_check_run>>");
    expect(sql).toContain("data_check_finding_stable_unique ON TABLE data_check_finding COLUMNS stable_key UNIQUE");
  });

  test("workbook_template：类型由业务数据定义——底层不枚举行业类型，仅管理员可增改删，workbook 引用为可选 record", async () => {
    const scripts = await loadTemplateScripts();
    const tpl = scripts.find((script) => script.name === "011-workbook-template.surql");

    expect(tpl).toBeDefined();
    const sql = tpl!.sql;

    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS workbook_template");
    // key 唯一索引：稳定业务标识 + 独立模板包幂等 seed 的依据
    expect(sql).toContain("DEFINE INDEX IF NOT EXISTS workbook_template_key_unique ON TABLE workbook_template COLUMNS key UNIQUE");
    // 展示元数据是数据字段，不是底层枚举：icon / accent 都在表里
    expect(sql).toContain("DEFINE FIELD IF NOT EXISTS icon ON TABLE workbook_template");
    expect(sql).toContain("DEFINE FIELD IF NOT EXISTS accent ON TABLE workbook_template");
    // 跨 workspace 隔离靠 db 边界：模板表不带 workspace 字段
    expect(sql).not.toMatch(/DEFINE FIELD IF NOT EXISTS workspace ON TABLE workbook_template/);
    // 模板全员可见，仅管理员可增改删
    expect(sql).toContain("FOR select WHERE $auth != NONE");
    expect(sql).toContain("FOR create, update, delete WHERE $auth.is_admin = true");
    // workbook 升级为 option record 引用——空=空白工作簿；底层不枚举类型字符串
    expect(sql).toContain("DEFINE FIELD OVERWRITE template ON TABLE workbook TYPE option<record<workbook_template>>");
    expect(sql).not.toContain("INSERT INTO workbook_template");
  });

  test("fn::current_user：JWT 会话($auth NONE)按 $token.sub 反查，RECORD 会话直接返回 $auth，函数对所有会话可调用", async () => {
    const scripts = await loadTemplateScripts();
    const fn = scripts.find((script) => script.name === "009-fn-current-user.surql");

    expect(fn).toBeDefined();
    const sql = fn!.sql;

    expect(sql).toContain("DEFINE FUNCTION OVERWRITE fn::current_user() -> option<record<user>>");
    // RECORD 路径：$auth 已是 user，直接取 id
    expect(sql).toMatch(/IF \$auth != NONE[\s\S]*?RETURN \$auth\.id/);
    // JWT 路径：按 $token.sub 反查 user.subject
    expect(sql).toMatch(/SELECT VALUE id FROM ONLY user WHERE subject = \$token\.sub/);
    // 函数需对所有会话可调用（admin/participant/employee 都要能拿当前用户）
    expect(sql).toContain("PERMISSIONS FULL");
  });

  test("grid 业务表归属 workspace database：无 workspace 字段，PERMISSIONS 只表达本 workspace 角色", async () => {
    const scripts = await loadTemplateScripts();
    const grid = scripts.find((script) => script.name === "006-tables-grid.surql");

    expect(grid).toBeDefined();
    const sql = grid!.sql;
    // workbook / sheet / dashboard_page 三张表都在
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS workbook");
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS sheet");
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS dashboard_page");
    // 隔离靠 db 边界：不带 workspace 字段，也不写跨 workspace 的嵌套子查询
    expect(sql).not.toMatch(/DEFINE FIELD IF NOT EXISTS workspace ON TABLE workbook/);
    expect(sql).not.toMatch(/<-has_workspace_member<-workspace/);
    // 同 workspace 任何登录用户可见
    expect(sql).toContain("FOR select WHERE $auth != NONE");
    // DDL 由 access 类型卡死，写操作交给管理员（builder/导入），普通成员不建表
    expect(sql).toMatch(/FOR create, update, delete WHERE \$auth\.is_admin = true/);
    // searchRecord 需要 sheet 的 table_name / column_defs
    expect(sql).toContain("DEFINE FIELD IF NOT EXISTS table_name ON TABLE sheet");
    // column_defs 用 OVERWRITE（c9a3972：旧库该字段类型不对，需要覆盖重定义才能写入 sheet）
    expect(sql).toMatch(/DEFINE FIELD OVERWRITE column_defs ON TABLE sheet/);
  });

  test("workflow_run 表归属 workspace database：无 workspace 字段，owner_user 默认归因到当前会话", async () => {
    const scripts = await loadTemplateScripts();
    const workflowRun = scripts.find((script) => script.name === "004-workflow-run.surql");

    expect(workflowRun).toBeDefined();
    const sql = workflowRun!.sql;
    // 归属由 workspace database 边界表达，不再带 workspace 字段
    expect(sql).not.toMatch(/DEFINE FIELD IF NOT EXISTS workspace ON TABLE workflow_run/);
    // owner_user 是 record<user>，默认取当前会话身份。归因走 fn::current_user()：
    // admin(JWT) 会话 $auth 为 NONE，靠 $token.sub 反查；participant/employee(RECORD) 直接返回 $auth。
    expect(sql).toContain("DEFINE FIELD IF NOT EXISTS owner_user ON TABLE workflow_run TYPE record<user>");
    expect(sql).toContain("DEFAULT fn::current_user()");
    // 至少覆盖 owner_user + status 的索引，便于恢复未完成 run
    expect(sql).toMatch(/DEFINE INDEX IF NOT EXISTS \w+ ON TABLE workflow_run COLUMNS owner_user, status/);
  });

  test("workflow_run 权限归属走 fn::current_user()：admin JWT 会话（$auth NONE）也能落 run 行", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "056-workflow-run-current-user-permissions.surql");

    expect(migration).toBeDefined();
    const sql = migration!.sql;
    // admin access 是 TYPE JWT，$auth=NONE；归属判断必须经 fn::current_user() 归一（022 同款先例），
    // 否则 FOR create 的 owner_user = $auth 恒 false，INSERT 被静默拒绝——管理员 run 不落行。
    expect(sql).toContain("DEFINE TABLE OVERWRITE workflow_run SCHEMAFULL CHANGEFEED 7d");
    expect(sql).toContain("FOR select WHERE owner_user = fn::current_user() OR fn::current_user().is_admin = true");
    expect(sql).toContain("FOR create WHERE owner_user = fn::current_user()");
    expect(sql).toContain("FOR update WHERE owner_user = fn::current_user()");
    expect(sql).toContain("FOR delete WHERE owner_user = fn::current_user() OR fn::current_user().is_admin = true");
    // 权限谓词不得再直接引用 $auth 判归属（只校验语句体，注释里的背景说明不算）
    const statement = sql.slice(sql.indexOf("DEFINE TABLE"));
    expect(statement).not.toMatch(/owner_user = \$auth/);
  });

  test("Mastra runtime storage schema covers workflow statuses, memory, and observability tables", async () => {
    const scripts = await loadTemplateScripts();
    const mastraStorage = scripts.find((script) => script.name === "005-mastra-runtime-storage.surql");

    expect(mastraStorage).toBeDefined();
    const sql = mastraStorage!.sql;
    expect(sql).toContain("DEFINE FIELD OVERWRITE status ON TABLE workflow_run");
    expect(sql).toContain('"pending"');
    expect(sql).toContain('"success"');
    expect(sql).toContain('"canceled"');
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS memory_resource");
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS memory_thread");
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS memory_message");
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS observability_span");
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS observability_event_raw");
    expect(sql).toMatch(/DEFINE FIELD IF NOT EXISTS owner_user ON TABLE memory_thread TYPE record<user> DEFAULT \$auth/);
    expect(sql).toMatch(/FOR select WHERE owner_user = \$auth OR \$auth\.is_admin = true/);
  });

  test("workflow_run terminal alert dedupe 字段在独立迁移中幂等定义", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "099-workflow-run-terminal-alert.surql");

    expect(migration).toBeDefined();
    expect(migration!.sql).toContain("DEFINE FIELD IF NOT EXISTS terminal_alerted_at ON TABLE workflow_run TYPE option<datetime>");
  });

  test("workflow_run terminal alert delivery 回执在独立迁移中幂等定义", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "100-workflow-run-terminal-delivery.surql");

    expect(migration).toBeDefined();
    expect(migration!.sql).toContain("DEFINE FIELD IF NOT EXISTS terminal_alert_delivered_at ON TABLE workflow_run TYPE option<datetime>");
  });

  test("resource 库表归属 workspace database：四张表齐全、无 workspace 字段、归因 DEFAULT $auth", async () => {
    const scripts = await loadTemplateScripts();
    const resource = scripts.find((script) => script.name === "008-resource-library.surql");

    expect(resource).toBeDefined();
    const sql = resource!.sql;
    // 四张资源表都在
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS resource_item");
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS resource_embedding");
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS workspace_embedding_profile");
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS research_session");
    // 隔离靠 db 边界：不带 workspace 字段，不写跨 workspace 嵌套，不残留 sync 时代结构
    expect(sql).not.toMatch(/DEFINE FIELD [\w ]+ workspace ON TABLE/);
    expect(sql).not.toContain("<-has_workspace_member<-workspace");
    expect(sql).not.toContain("app_user");
    expect(sql).not.toContain("local_resource_session_link");
    expect(sql).not.toContain("_origin_session_id");
    // 归因走当前会话身份（真人或虚拟员工）
    expect(sql).toContain("DEFINE FIELD IF NOT EXISTS created_by ON TABLE resource_item TYPE record<user> DEFAULT $auth");
    expect(sql).toContain("DEFINE FIELD IF NOT EXISTS created_by ON TABLE research_session TYPE record<user> DEFAULT $auth");
    // 共享库：成员可读写，删除仅管理员
    expect(sql).toMatch(/resource_item SCHEMAFULL[\s\S]*?FOR select WHERE \$auth != NONE/);
    expect(sql).toMatch(/resource_item SCHEMAFULL[\s\S]*?FOR delete WHERE \$auth\.is_admin = true/);
    // 检索过程私有：创建者或管理员可见
    expect(sql).toMatch(/research_session SCHEMAFULL[\s\S]*?FOR select WHERE created_by = \$auth OR \$auth\.is_admin = true/);
  });

  test("resource_embedding 保留 (resource, profile_key) 唯一索引与 status 枚举；profile 仅管理员可写", async () => {
    const scripts = await loadTemplateScripts();
    const sql = scripts.find((script) => script.name === "008-resource-library.surql")!.sql;

    // embedding 行按 (resource, profile_key) 唯一，写入走 ON DUPLICATE KEY UPDATE
    expect(sql).toMatch(/DEFINE INDEX IF NOT EXISTS \w+ ON TABLE resource_embedding COLUMNS resource, profile_key UNIQUE/);
    expect(sql).toContain("DEFINE FIELD IF NOT EXISTS resource ON TABLE resource_embedding TYPE record<resource_item>");
    // V1 无 enqueue/retry endpoint，但 disabled/失败状态语义保留
    expect(sql).toMatch(/status ON TABLE resource_embedding[\s\S]*?\["disabled", "pending", "indexed", "failed", "stale"\]/);
    expect(sql).toContain("DEFINE FIELD IF NOT EXISTS vector ON TABLE resource_embedding TYPE array<float>");
    // embedding profile：成员可读、仅管理员可写；维度必须为正
    expect(sql).toMatch(/workspace_embedding_profile SCHEMAFULL[\s\S]*?FOR create, update, delete WHERE \$auth\.is_admin = true/);
    expect(sql).toMatch(/dimensions ON TABLE workspace_embedding_profile TYPE int[\s\S]*?ASSERT \$value > 0/);
  });

  test("资源库身份修复兼容 JWT admin 与 RECORD 会话", async () => {
    const scripts = await loadTemplateScripts();
    const repair = scripts.find((script) => script.name === "022-resource-library-current-user.surql");

    expect(repair).toBeDefined();
    expect(repair!.sql).toContain("DEFAULT fn::current_user()");
    expect(repair!.sql).toContain("created_by = fn::current_user()");
    expect(repair!.sql).not.toContain("DEFAULT $auth");
  });

  test("activity_event 表归属 workspace database：归因 fn::current_user()、verb 枚举、静态表挂 event", async () => {
    const scripts = await loadTemplateScripts();
    const activity = scripts.find((script) => script.name === "010-activity-event.surql");

    expect(activity).toBeDefined();
    const sql = activity!.sql;

    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS activity_event");
    // 隔离靠 db 边界：不带 workspace 字段
    expect(sql).not.toMatch(/DEFINE FIELD [\w ]+ workspace ON TABLE activity_event/);
    // 归因走当前会话身份（009），与 admin/participant/employee 三路兼容
    expect(sql).toContain("DEFINE FIELD IF NOT EXISTS actor ON TABLE activity_event TYPE option<record<user>> DEFAULT fn::current_user()");
    // verb 用枚举约束，覆盖 workbook / field / record 写入动词
    expect(sql).toMatch(/verb ON TABLE activity_event TYPE string\s+ASSERT \$value INSIDE \[/);
    expect(sql).toContain('"workbook.create"');
    expect(sql).toContain('"record.write"');
    // 同 workspace 任何登录用户可读可写动态，仅管理员可改删
    expect(sql).toContain("FOR select WHERE $auth != NONE");
    expect(sql).toContain("FOR create WHERE $auth != NONE");
    expect(sql).toMatch(/FOR update, delete WHERE \$auth\.is_admin = true/);
    // created_at 带索引供列表倒序 / 趋势聚合
    expect(sql).toMatch(/DEFINE INDEX IF NOT EXISTS \w+ ON TABLE activity_event COLUMNS created_at/);
    // 静态业务表写入即落动态
    expect(sql).toContain("DEFINE EVENT OVERWRITE workbook_activity ON TABLE workbook");
    expect(sql).toContain("DEFINE EVENT OVERWRITE sheet_activity ON TABLE sheet");
    expect(sql).toContain("DEFINE EVENT OVERWRITE dashboard_page_activity ON TABLE dashboard_page");
    expect(sql).toContain("CREATE activity_event CONTENT");
  });

  test("119 preserves the activity vocabulary and adds normal workbook lifecycle classifications", async () => {
    const migration = (await loadTemplateScripts()).find(script => script.version === 119);
    expect(migration?.name).toBe("119-workbook-entity-lifecycle.surql");
    const sql = migration!.sql;
    for (const verb of ["workbook.create", "workbook.rename", "workbook.delete", "workbook.trash", "workbook.restore", "workbook.delete_permanent", "sheet.create", "sheet.delete", "dashboard.create", "dashboard.delete", "field.define", "field.remove", "record.write", "record.create", "record.update", "record.delete", "ai.write", "resource.save"]) {
      expect(sql).toContain(`"${verb}"`);
    }
    expect(sql).toContain("DEFINE FUNCTION IF NOT EXISTS fn::workbook_entity_guard_enabled()");
    expect(sql).toMatch(/SELECT VALUE \(SELECT id, lifecycle FROM ONLY \$parent\.workbook\)\s+FROM sheet WHERE table_name = \$table LIMIT 1/);
    expect(sql).toContain('IF array::len($owners) = 0 OR $owners[0] = NONE { RETURN "unbound"; }');
    expect(sql).not.toContain("FOR UPDATE");
    expect(sql).toContain('RETURN $state = "unbound"');
    expect(sql).toContain('THROW "workbook:trash-read-only"');
    expect(sql).toContain("DEFINE FIELD IF NOT EXISTS workbook_binding_unresolved");
    expect(sql).toContain('change_kind: string::lowercase($event)');
    expect(sql).toContain('fn::claims_record_changes($before, $after)');
    expect(sql).not.toMatch(/(?:UPDATE|DELETE)\s+(?:workbook|sheet|activity_event)\b/iu);
    expect(sql).not.toContain("DEFINE EVENT OVERWRITE workbook_trash_lifecycle_guard");
  });

  test("通知终态增量把结构化 answer 纳入与 resolution 同一守卫事件", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "032-notification-answer-terminal.surql");
    expect(migration).toBeDefined();
    const sql = migration!.sql;
    // OVERWRITE 既有事件而非新增第二个事件：终态语义只有一处事实来源
    expect(sql).toContain("DEFINE EVENT OVERWRITE user_notification_resolution_guard ON TABLE user_notification");
    expect(sql).toContain("$before.answer != NONE AND $after.answer != $before.answer");
    expect(sql).toContain("$before.resolution != NONE AND $after.resolution != $before.resolution");
    expect(sql).toContain("$before.resolved_at != NONE AND $after.resolved_at != $before.resolved_at");
  });

  test("VER03 持久化触发表以幂等键唯一索引收敛重复投递，且只允许 employee 自写", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "034-employee-trigger.surql");

    expect(migration?.version).toBe(34);
    const sql = migration?.sql ?? "";
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS employee_trigger SCHEMAFULL/);
    expect(sql).toMatch(/DEFINE INDEX IF NOT EXISTS \w+ ON TABLE employee_trigger COLUMNS idempotency_key UNIQUE/);
    expect(sql).toContain('FOR create WHERE $auth.kind = "virtual"');
    expect(sql).toContain("FOR update WHERE employee = $auth");
    expect(sql).toContain("payload_ref ON TABLE employee_trigger TYPE option<string>");
    expect(sql).toContain("chain_depth ON TABLE employee_trigger TYPE int DEFAULT 0");
    expect(sql).toContain('"pending", "leased", "running", "waiting", "completed", "failed"');
  });

  test("044 通知 purpose 默认桶通用化：DEFAULT info、枚举不变、READONLY 保留", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "044-notification-generic-purpose.surql");

    expect(migration?.version).toBe(44);
    const sql = migration?.sql ?? "";
    expect(sql).toContain("DEFINE FIELD OVERWRITE purpose ON TABLE user_notification");
    expect(sql).toContain('DEFAULT "info"');
    expect(sql).toContain("READONLY");
    expect(sql).toContain('"claims-risk", "office-request", "info"');
    expect(sql).not.toContain('DEFAULT "claims-risk"');
  });

  test("VER05 用量账本按 (employee, day) 唯一、计量来源分列且含 signal CAS 位", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "037-employee-budget-gates.surql");

    expect(migration?.version).toBe(37);
    const sql = migration?.sql ?? "";
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS employee_token_usage SCHEMAFULL/);
    expect(sql).toMatch(/DEFINE INDEX IF NOT EXISTS \w+ ON TABLE employee_token_usage COLUMNS employee, day UNIQUE/);
    expect(sql).toContain('FOR create WHERE $auth.kind = "virtual"');
    expect(sql).toContain("FOR update WHERE employee = $auth");
    expect(sql).toContain("provider_input_tokens ON TABLE employee_token_usage TYPE int");
    expect(sql).toContain("provider_output_tokens ON TABLE employee_token_usage TYPE int");
    expect(sql).toContain("estimated_input_tokens ON TABLE employee_token_usage TYPE int");
    expect(sql).toContain("estimated_output_tokens ON TABLE employee_token_usage TYPE int");
    expect(sql).toContain("budget_signal_at ON TABLE employee_token_usage TYPE option<datetime>");
  });

  test("keeps JWT access placeholders by default and can render them for backend execution", async () => {
    const rawScripts = await loadTemplateScripts();
    const rawSql = rawScripts.map((script) => script.sql).join("\n");

    // 001、007、061 各两处（admin / participant 各一）
    expect(rawSql.match(/<__OIDC_JWKS_URL__>/g)?.length).toBe(6);
    expect(rawScripts[0]?.sql).toContain("DEFINE ACCESS OVERWRITE employee");
    expect(rawScripts[0]?.sql).not.toContain("DEFINE ACCESS employee ON DATABASE TYPE RECORD\n  WITH JWT");

    const renderedScripts = await loadTemplateScripts({
      oidcJwksUrl: "https://issuer.example.test/jwks.json",
    });
    const renderedSql = renderedScripts.map((script) => script.sql).join("\n");

    expect(renderedSql).not.toContain("<__OIDC_JWKS_URL__>");
    expect(renderedSql.match(/https:\/\/issuer\.example\.test\/jwks\.json/g)?.length).toBe(6);
  });

  test("LCA14 返工：049 增量为 resource_item.evidence 补 FLEXIBLE 子定义并修复既有隐式子字段", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "049-resource-item-evidence-flexible.surql");

    expect(migration?.version).toBe(49);
    const sql = migration?.sql ?? "";
    expect(sql).toMatch(/DEFINE FIELD IF NOT EXISTS evidence\.\* ON TABLE resource_item TYPE object FLEXIBLE/);
    expect(sql).toMatch(/ALTER FIELD evidence\.\* ON TABLE resource_item FLEXIBLE/);
    // 只加字段定义：不改写、不删除任何已有数据行或既有字段。
    expect(sql).not.toMatch(/UPDATE |DELETE |REMOVE /i);
  });

  test("11.1：050 只新增 creditor_roster / enterprise_ledger 结构", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "050-claims-reconciliation.surql");

    expect(migration?.version).toBe(50);
    const sql = migration?.sql ?? "";
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS creditor_roster SCHEMAFULL/);
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS enterprise_ledger SCHEMAFULL/);
    expect(sql).toMatch(/creditor_roster_identity_code_unique/);
    expect(sql).toMatch(/fn::current_user\(\) != NONE/);
    expect(sql).not.toMatch(/UPDATE |DELETE |REMOVE /i);
  });

  test("11.1：051 只新增 claim_access_token / claim_submission / claim_attachment 结构", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "051-claims-portal.surql");

    expect(migration?.version).toBe(51);
    const sql = migration?.sql ?? "";
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS claim_access_token SCHEMAFULL/);
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS claim_submission SCHEMAFULL/);
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS claim_attachment SCHEMAFULL/);
    expect(sql).toMatch(/claim_access_token_hash_unique/);
    expect(sql).toMatch(/claim_submission_roster_unique/);
    expect(sql).toMatch(/FOR create, update, delete\s+WHERE false/);
    expect(sql).toMatch(/fn::current_user\(\) != NONE/);
    expect(sql).not.toMatch(/UPDATE |DELETE |REMOVE /i);
  });

  test("11.1：052 为 claim_submission.rate_segments 补 FLEXIBLE 子定义", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "052-claims-rate-segments-flexible.surql");

    expect(migration?.version).toBe(52);
    const sql = migration?.sql ?? "";
    expect(sql).toMatch(
      /DEFINE FIELD IF NOT EXISTS rate_segments\.\* ON TABLE claim_submission TYPE object FLEXIBLE/,
    );
    expect(sql).toMatch(/ALTER FIELD rate_segments\.\* ON TABLE claim_submission FLEXIBLE/);
    expect(sql).not.toMatch(/UPDATE |DELETE |REMOVE /i);
  });

  test("11.1：053 只新增 interest_calculation 追加式快照表", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "053-interest-calculation.surql");

    expect(migration?.version).toBe(53);
    const sql = migration?.sql ?? "";
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS interest_calculation SCHEMAFULL/);
    expect(sql).toMatch(/FOR select, create\s+WHERE fn::current_user\(\) != NONE/);
    expect(sql).toMatch(/FOR update, delete\s+WHERE false/);
    expect(sql).toMatch(/submission_id ON TABLE interest_calculation\s+TYPE record<claim_submission> READONLY/);
    expect(sql).toMatch(/rule_version ON TABLE interest_calculation\s+TYPE string READONLY/);
    expect(sql).toMatch(/segments\.\* ON TABLE interest_calculation\s+TYPE object FLEXIBLE/);
    expect(sql).toMatch(/calculated_at ON TABLE interest_calculation\s+TYPE datetime READONLY/);
    expect(sql).toMatch(/interest_calculation_submission/);
    expect(sql).not.toMatch(/UPDATE |DELETE |REMOVE /i);
  });

  test("11.1：054 为 interest_calculation.segments 补 FLEXIBLE 子定义", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "054-interest-calculation-segments-flexible.surql");

    expect(migration?.version).toBe(54);
    const sql = migration?.sql ?? "";
    expect(sql).toMatch(
      /DEFINE FIELD IF NOT EXISTS segments\.\* ON TABLE interest_calculation TYPE object FLEXIBLE/,
    );
    expect(sql).toMatch(/ALTER FIELD segments\.\* ON TABLE interest_calculation FLEXIBLE/);
    expect(sql).not.toMatch(/UPDATE |DELETE |REMOVE /i);
  });

  test("11.1：055 新增 reconciliation_finding 与 claim_supplement", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "055-claims-reconciliation-finding.surql");

    expect(migration?.version).toBe(55);
    const sql = migration?.sql ?? "";
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS reconciliation_finding SCHEMAFULL/);
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS claim_supplement SCHEMAFULL/);
    expect(sql).toMatch(/reconciliation_finding_identity_unique/);
    expect(sql).toMatch(/claim_supplement_submission/);
    expect(sql).toMatch(/FOR update, delete\s+WHERE false/);
    expect(sql).toMatch(/ALLINSIDE \["amount_mismatch", "interest_mismatch", "missing_evidence", "identity_mismatch"\]/);
    expect(sql).not.toMatch(/UPDATE |DELETE |REMOVE /i);
  });

  test("070：独立的 V2 会议控制面不移除 V1", async () => {
    const scripts = await loadTemplateScripts();
    const v1 = scripts.find((script) => script.version === 69);
    expect(v1?.name).toBe("069-native-meeting.surql");
    expect(v1?.sql).toContain("fn::meeting_capability");
    expect(scripts.find((script) => script.version === 70)?.name).toBe("070-meeting-v2.surql");
  });

  test("071：名册准入迁移追加到 V2 控制面", async () => {
    const scripts = await loadTemplateScripts();
    expect(scripts.find((script) => script.version === 71)?.name).toBe("071-roster-meeting.surql");
  });

  test("072：名册会议签到与表决回写迁移在名册会议后追加", async () => {
    const scripts = await loadTemplateScripts();
    expect(scripts.filter(({ version }) => version >= 71 && version <= 73).map(({ name }) => name)).toEqual([
      "071-roster-meeting.surql",
      "072-roster-meeting-records.surql",
      "073-meeting-evidence-projection.surql",
    ]);
    expect(WORKSPACE_TEMPLATE_VERSION).toBe(scripts.at(-1)?.version);
  });

  test("073：会议存证仅投影可信根且拒绝改删", async () => {
    const migration = (await loadTemplateScripts()).find(({ version }) => version === 73);
    expect(migration?.name).toBe("073-meeting-evidence-projection.surql");
    expect(migration?.sql).toContain("SCHEMAFULL PERMISSIONS NONE");
    expect(migration?.sql).toContain("TYPE bytes READONLY");
    expect(migration?.sql).toContain('["UPDATE", "DELETE"]');
  });

  test("外部协作者门户 v2 的四个迁移按顺序追加", async () => {
    const scripts = await loadTemplateScripts();
    expect(scripts.filter((script) => script.version >= 64 && script.version <= 67).map((script) => script.name)).toEqual([
      "064-claims-portal-progress.surql",
      "065-claims-portal-decisions.surql",
      "066-claims-portal-token-issuance.surql",
      "067-claims-portal-supplement-templates.surql",
    ]);
    expect(WORKSPACE_TEMPLATE_VERSION).toBe(scripts.at(-1)?.version);
  });

  test("076：债权人公告迁移紧接 075 申报明细", async () => {
    const scripts = await loadTemplateScripts();
    expect(scripts.filter(({ version }) => version >= 74 && version <= 76).map(({ name }) => name)).toEqual([
      "074-roster-meeting-gateway.surql",
      "075-claims-portal-multiclaim.surql",
      "076-creditor-announcements.surql",
    ]);
    expect(WORKSPACE_TEMPLATE_VERSION).toBe(scripts.at(-1)?.version);
  });

  test("068 在既有元素字段修正和门户迁移后放宽模板列数组", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "068-template-column-flexibility.surql");
    expect(migration?.version).toBe(68);
    expect(WORKSPACE_TEMPLATE_VERSION).toBeGreaterThanOrEqual(68);
    expect(migration?.sql).toContain("DEFINE FIELD OVERWRITE sheet_defs.*.column_defs ON TABLE workbook_template");
    expect(migration?.sql).toContain("TYPE array<object> FLEXIBLE DEFAULT []");
    expect(scripts.find((script) => script.version === 63)?.name).toBe("063-template-flexible-array-elements.surql");
  });

  test("a1e2791c/ad5d63f0：059 funnel_event 追加式漏斗事件——去 subject、触发点幂等、无内容字段", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "059-funnel-event.surql");

    expect(migration?.version).toBe(59);
    const sql = migration?.sql ?? "";
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS funnel_event SCHEMAFULL CHANGEFEED 7d/);
    expect(sql).toMatch(/FOR create WHERE \$auth != NONE/);
    // 返工 B1：不存主体 id，也不设主体唯一索引；幂等靠事件触发点。
    expect(sql).not.toContain("subject");
    expect(sql).not.toMatch(/funnel_event_subject_unique/);
    // 五个可落行事件；return_week2 由聚合任务推算，不在本表落行。
    for (const event of ["first_login", "template_created", "import_succeeded", "first_success", "ai_proposal_adopted"]) {
      expect(sql).toContain(`event: "${event}"`);
    }
    // 幂等：仅 first_success 需要全局首个查重；其余事件挂在 CREATE 或带 $before 的边沿 UPDATE 上。
    expect((sql.match(/SELECT VALUE id FROM funnel_event WHERE event =/g) ?? []).length).toBe(1);
    expect(sql).toContain('event = "first_success" LIMIT 1');
    expect(sql).toMatch(/\$before\.status NOT IN \["completed", "partial_failure"\]/);
    expect(sql).toMatch(/\$before\.status != "consumed" OR \$before\.consumed_by != "write-confirmed"/);
    expect(sql).toMatch(/WHEN \$event = "CREATE" AND \$after\.kind = "human"/);
    expect(sql).toMatch(/WHEN \$event = "CREATE" AND \$after\.template != NONE/);
    // 行内不含内容字段：只有 event / day / created_at。
    expect(sql).toMatch(/DEFINE FIELD IF NOT EXISTS event ON TABLE funnel_event/);
    expect(sql).toMatch(/DEFINE FIELD IF NOT EXISTS day ON TABLE funnel_event/);
    expect(sql).toMatch(/DEFINE FIELD IF NOT EXISTS created_at ON TABLE funnel_event/);
    expect((sql.match(/DEFINE FIELD IF NOT EXISTS \w+ ON TABLE funnel_event/g) ?? []).length).toBe(3);
    expect(sql).not.toMatch(/DEFINE FIELD[^\n]*content|DEFINE FIELD[^\n]*amount|DEFINE FIELD[^\n]*email/);
    // 只允许 DEFINE/INSERT 类语句；WHEN $event = "UPDATE" 是事件条件，不是写语句。
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE|REMOVE)\s/mi);
  });

  test("返工 R4：060 收紧 funnel_event 写入、first_login 只计真实绑定、ai_proposal_adopted 只计首次确认", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "060-funnel-event-fixes.surql");

    expect(migration?.version).toBe(60);
    const sql = migration?.sql ?? "";
    // 普通会话不能直接 CREATE；select / update / delete 口径与 059 相同。
    expect(sql).toMatch(/DEFINE TABLE OVERWRITE funnel_event SCHEMAFULL CHANGEFEED 7d/);
    expect(sql).toMatch(
      /FOR select WHERE \$auth != NONE,\s+FOR create NONE,\s+FOR update, delete WHERE \$auth\.is_admin = true;/,
    );
    expect(sql).not.toMatch(/FOR create WHERE/);
    // first_login：添加成员（subject 为 NONE）不计；首次绑定的边沿 UPDATE 与带 subject 的创建计一次。
    expect(sql).toMatch(/DEFINE EVENT OVERWRITE user_first_login_funnel ON TABLE user/);
    expect(sql).toMatch(/\$after\.subject != NONE/);
    expect(sql).toMatch(/\$event = "CREATE"\s+OR \(\$event = "UPDATE" AND \(\$before\.subject = NONE/);
    // ai_proposal_adopted：只认 pending → consumed 的首次确认；释放回滚（resumed → consumed）不计。
    expect(sql).toMatch(/DEFINE EVENT OVERWRITE chat_write_fence_funnel ON TABLE chat_write_fence/);
    expect(sql).toMatch(/\$before\.status = "pending"/);
    expect(sql).not.toMatch(/\$before\.consumed_by/);
    // 只改定义，不改写或删除任何数据行。
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE|REMOVE|INSERT)\s/mi);
  });

  test("PG-1：057 为 chat_delivery 增 run_diagnostic FLEXIBLE 字段（纯增量）", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "057-run-diagnostics.surql");

    expect(migration?.version).toBe(57);
    const sql = migration?.sql ?? "";
    expect(sql).toMatch(
      /DEFINE FIELD IF NOT EXISTS run_diagnostic ON TABLE chat_delivery TYPE option<object> FLEXIBLE/,
    );
    // 纯增量字段，不改写/删除已有数据。
    expect(sql).not.toMatch(/UPDATE |DELETE |REMOVE |OVERWRITE/i);
  });

  test("PG-1：058 建 chat_write_fence 提案写栅栏表（纯新增结构）", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.name === "058-chat-write-fence.surql");

    expect(migration?.version).toBe(58);
    const sql = migration?.sql ?? "";
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS chat_write_fence SCHEMAFULL/);
    // owner_user 是写栅栏的身份边界：只能读写自己的行，且禁用身份无栅栏。
    expect(sql).toMatch(/owner_user ON chat_write_fence TYPE record<user> DEFAULT fn::current_user\(\) READONLY/);
    expect(sql).toMatch(/FOR select, create, update WHERE owner_user = fn::current_user\(\)/);
    // 删除一律禁止：已消费的栅栏行必须留作审计与幂等依据。
    expect(sql).toMatch(/FOR delete NONE/);
    // (run_id, suspend_path) 唯一 = exactly-once 消费键；同一次 suspend 跨标签页只有一行。
    expect(sql).toMatch(
      /DEFINE INDEX IF NOT EXISTS chat_write_fence_suspend_unique ON chat_write_fence COLUMNS run_id, suspend_path UNIQUE/,
    );
    expect(sql).toMatch(/DEFINE INDEX IF NOT EXISTS chat_write_fence_owner_status ON chat_write_fence COLUMNS owner_user, status/);
    // status 白名单 + suspend_kind 白名单：消费判定只认 pending。
    expect(sql).toMatch(/\$value INSIDE \["pending", "consumed", "resumed", "abandoned"\]/);
    expect(sql).toMatch(/\$value INSIDE \["await-write-confirm", "ambiguous", "resource-candidates", "manual-research", "authorization_changed"\]/);
    // 纯新增：没有任何改写或删除已有数据的语句。
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE|REMOVE|OVERWRITE)\b/im);
  });

  test("078：会议多维归档、决议公告分类与书面发言表按顺序追加", async () => {
    const scripts = await loadTemplateScripts();
    const migration = scripts.find((script) => script.version === 78);
    expect(migration?.name).toBe("078-meeting-archive-resolution-and-statements.surql");
    const sql = migration?.sql ?? "";
    expect(sql).toContain('"resolution"');
    expect(sql).toContain("DEFINE FIELD IF NOT EXISTS ballot_sheet ON TABLE roster_meeting TYPE option<record<sheet>>");
    expect(sql).toContain("FOR select, create FULL FOR update NONE");
    expect(sql).toContain("DEFINE API OVERWRITE '/internal/roster-meeting/sheets'");
    expect(sql).toContain("$meeting.ballot_sheet");
    expect(sql).toContain("DEFINE API OVERWRITE '/internal/roster-meeting/archive'");
    expect(sql).toContain("DEFINE TABLE IF NOT EXISTS roster_meeting_statement SCHEMAFULL");
    expect(sql).toContain('ASSERT $value INSIDE ["question", "statement"]');
    expect(sql).toContain("FOR select, create WHERE fn::is_roster_meeting_gateway()");
    expect(sql).toContain("FOR update, delete NONE");
  });

  test("079：案件主档、职工调查清单、异议、收款账户及法院裁定按顺序追加", async () => {
    const migration = (await loadTemplateScripts()).find(({ version }) => version === 79);
    expect(migration?.name).toBe("079-bankruptcy-case-objections-and-payout.surql");
    const sql = migration?.sql ?? "";
    for (const table of ["bankruptcy_case", "employee_claim", "claim_objection", "creditor_payout_account", "court_ruling"]) {
      const permissions = sql.split(`DEFINE TABLE IF NOT EXISTS ${table} SCHEMAFULL PERMISSIONS`)[1]?.split(";")[0];
      expect(permissions).toContain("IF session::ac() = 'roster_meeting_gateway' { false }");
      expect(permissions).toContain("fn::current_user() != NONE AND fn::current_user().disabled_at = NONE");
      if (table !== "creditor_payout_account") expect(permissions).toContain("fn::current_user().is_admin = true");
    }
    expect(sql).toContain('($next = "final" AND $previous INSIDE ["decision_published", "litigation_pending"])');
    expect(sql).toContain('IF $stage NOTINSIDE ["under_review", "decision_published", "objected", "litigation_pending"]');
    expect(sql).toContain("court_ruling_confirm_claims");
    expect(sql).toContain("creditor_payout_account_roster ON TABLE creditor_payout_account COLUMNS roster_id UNIQUE");
  });

  test("080：会议计票设置、名册计票投影及归档字段按顺序追加", async () => {
    const migration = (await loadTemplateScripts()).find(({ version }) => version === 80);
    expect(migration?.name).toBe("080-roster-meeting-voting-groups.surql");
    const sql = migration?.sql ?? "";
    expect(sql).toContain("DEFINE FIELD IF NOT EXISTS voting_settings ON TABLE roster_meeting");
    expect(sql).toContain("IF session::ac() = 'roster_meeting_gateway' { false }");
    expect(sql).toContain("fn::current_user().is_admin = true");
    expect(sql).toContain("DEFINE API OVERWRITE '/internal/roster-meeting/voting-basis'");
    expect(sql).toContain("legal_result: $row.legal_result");
  });

  test("091：会议计票基数网关返回名称、身份键及案件债权核定记录", async () => {
    const migration = (await loadTemplateScripts()).find(({ version }) => version === 91);
    expect(migration?.name).toBe("091-roster-meeting-voting-basis-case-claims.surql");
    const sql = migration?.sql ?? "";
    expect(sql).toContain("DEFINE API OVERWRITE '/internal/roster-meeting/voting-basis'");
    expect(sql).toContain("$this[$meeting.display_field] AS name");
    expect(sql).toContain("claimSubmissions:");
    expect(sql).toContain("claimDecisions:");
  });
  test("081：财产、费用与执行批次继承成员读权限、管理员写权限及网关隔离", async () => {
    const migration = (await loadTemplateScripts()).find((script) => script.version === 81);
    expect(migration?.name).toBe("081-estate-assets-and-distribution.surql");
    const sql = migration?.sql ?? "";
    for (const table of ["estate_asset", "estate_expense", "distribution_batch_item"]) {
      const permissions = sql.split(`DEFINE TABLE IF NOT EXISTS ${table} SCHEMAFULL PERMISSIONS`)[1]?.split(";")[0];
      expect(permissions?.match(/IF session::ac\(\) = 'roster_meeting_gateway' \{ false \}/gu)).toHaveLength(2);
      expect(permissions).toContain("fn::current_user() != NONE AND fn::current_user().disabled_at = NONE");
      expect(permissions).toContain("fn::current_user().is_admin = true");
    }
    expect(sql).toContain("COLUMNS batch_name, line_no UNIQUE");
    expect(sql).toContain("COLUMNS ruling_id, line_no UNIQUE");
    expect(sql).toContain("distribution_batch_receipt");
    expect(sql).toContain("'conciliation_to_liquidation'");
  });

  test("082：会议文字记录与纪要成员可读、仅主持人可写、发言只追加且网关隔离", async () => {
    const migration = (await loadTemplateScripts()).find(({ version }) => version === 82);
    expect(migration?.name).toBe("082-meeting-notes.surql");
    const sql = migration?.sql ?? "";
    for (const table of ["meeting_note", "meeting_utterance"]) {
      const permissions = sql.split(`DEFINE TABLE IF NOT EXISTS ${table} SCHEMAFULL PERMISSIONS`)[1]?.split(";")[0];
      expect(permissions?.match(/IF session::ac\(\) = 'roster_meeting_gateway' \{ false \}/gu)).toHaveLength(2);
      expect(permissions).toContain('fn::current_user().kind = "human"');
    }
    expect(sql).toContain("AND host = fn::current_user()");
    expect(sql).toContain("AND note.host = fn::current_user()");
    expect(sql).toContain("FOR update, delete NONE;");
    expect(sql).toContain('ASSERT $value INSIDE ["none", "generating", "ready", "failed"]');
  });

  test("按顺序注册 082 至 085 的会议、债权审查、分配与重整迁移", async () => {
    const scripts = await loadTemplateScripts();
    expect(scripts.filter(({ version }) => version >= 82 && version <= 85).map(({ version, name }) => ({ version, name }))).toEqual([
      { version: 82, name: "082-meeting-notes.surql" },
      { version: 83, name: "083-dispute-integrity-approval-and-transfer.surql" },
      { version: 84, name: "084-reorg-execution-and-supplemental-distribution.surql" },
      { version: 85, name: "085-conversion-deposit-and-dossier-audit.surql" },
    ]);
    expect(WORKSPACE_TEMPLATE_VERSION).toBeGreaterThanOrEqual(85);
    expect(WORKSPACE_TEMPLATE_VERSION).toBe(scripts.at(-1)?.version);
  });

  test("083：拟稿和转让台账隔离门户与会议网关", async () => {
    const migration = (await loadTemplateScripts()).find(({ version }) => version === 83);
    expect(migration?.name).toBe("083-dispute-integrity-approval-and-transfer.surql");
    const sql = migration?.sql ?? "";
    const gatewayFence = "WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {";
    const portalFence = "session::ac() != 'creditor_portal'";
    const externalFence = "session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway']";
    const draft = sql.split("DEFINE TABLE IF NOT EXISTS claim_decision_draft SCHEMAFULL PERMISSIONS")[1]?.split(";")[0];
    expect(draft).toContain(`FOR select, create, update ${gatewayFence}`);
    expect(draft).toContain(portalFence);
    expect(draft).toContain("FOR delete NONE");
    const transfer = sql.split("DEFINE TABLE IF NOT EXISTS claim_transfer_record SCHEMAFULL PERMISSIONS")[1]?.split(";")[0];
    expect(transfer).toContain(`FOR select ${gatewayFence}`);
    expect(transfer).toContain(`FOR create ${gatewayFence}`);
    expect(transfer?.split(portalFence)).toHaveLength(3);
    expect(transfer).toContain("FOR update, delete NONE");
    for (const field of ["account_name", "bank_name", "account_number", "bank_code"]) {
      const definition = sql.split(`DEFINE FIELD IF NOT EXISTS ${field} ON TABLE employee_claim`)[1]?.split(";")[0];
      expect(definition).toContain(`FOR select, create, update WHERE ${externalFence}`);
    }
  });

  test("084：新台账和新增字段显式隔离债权门户及名册会议网关", async () => {
    const scripts = await loadTemplateScripts();
    const { sql } = scripts.find(({ version }) => version === 84)!;
    const gatewayFence = "WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {";
    const portalFence = "session::ac() != 'creditor_portal'";
    const fence = "session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway']";
    const priorMigration = scripts.find(({ version }) => version === 81)!;
    expect(priorMigration.sql).toContain("distribution_batch_by_name ON TABLE distribution_batch_item COLUMNS batch_name, line_no UNIQUE");
    expect(sql).toContain("REMOVE INDEX IF EXISTS distribution_batch_by_ruling ON TABLE distribution_batch_item");
    for (const header of [
      "DEFINE TABLE IF NOT EXISTS reorg_investor SCHEMAFULL PERMISSIONS",
      "DEFINE TABLE IF NOT EXISTS reorg_plan_milestone SCHEMAFULL PERMISSIONS",
      "ALTER TABLE distribution_batch_item PERMISSIONS",
      "ALTER TABLE bankruptcy_case PERMISSIONS",
    ]) {
      const permissions = sql.split(header)[1]?.split(";")[0];
      expect(permissions).toContain(`FOR select ${gatewayFence}`);
      expect(permissions).toContain(`FOR create, update ${gatewayFence}`);
      expect(permissions?.split(portalFence)).toHaveLength(3);
      expect(permissions).toContain("FOR delete NONE");
    }
    const guard = sql.split("distribution_supplemental_guard SCHEMAFULL PERMISSIONS")[1]?.split(";")[0];
    expect(guard).toContain(`FOR select ${gatewayFence}`);
    expect(guard).toContain(portalFence);
    expect(guard).toContain("FOR create, update, delete NONE");
    for (const [table, fields] of [
      ["distribution_batch_item", ["is_disputed_reserve", "parent_batch_name", "original_item_id", "judgment_note", "payout_status"]],
      ["bankruptcy_case", ["court_approved_remuneration", "last_distribution_notice_date", "claims_table_published_date",
        "first_meeting_date", "reorg_order_date", "reorg_supervision_report"]],
    ] as const) {
      for (const field of fields) {
        const definition = sql.split(`${field} ON TABLE ${table} TYPE`)[1]?.split(";")[0];
        expect(definition).toContain(`FOR select, create, update WHERE ${fence}`);
      }
    }
  });

  test("084：通知风险类型仅扩展 041 的枚举，保留可空、只读和字段权限", async () => {
    const scripts = await loadTemplateScripts();
    const definition = /DEFINE FIELD OVERWRITE risk_type ON TABLE user_notification[^;]+;/u;
    const prior = definition.exec(scripts.find(({ version }) => version === 41)!.sql)![0];
    const current = definition.exec(scripts.find(({ version }) => version === 84)!.sql)?.[0];
    expect(current).toBe(prior.replace('"amount-anomaly"]', '"amount-anomaly", "statutory-deadline"]'));
  });

  test("085：第 56 条审查费、只追加的转换快照和保证金财产关联", async () => {
    const migration = (await loadTemplateScripts()).find(({ version }) => version === 85);
    expect(migration?.name).toBe("085-conversion-deposit-and-dossier-audit.surql");
    const sql = migration?.sql ?? "";
    expect(sql).toContain("supplement_fee_standard ON TABLE bankruptcy_case TYPE option<string>");
    expect(sql).toContain("string::len(string::trim($value)) INSIDE 1..=500");
    expect(sql).toContain("PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway']");
    expect(sql).toContain("ALTER FIELD procedure_conversions.* ON TABLE bankruptcy_case FLEXIBLE");
    expect(sql).toContain("conversion history is append only");
    expect(sql).toContain("deposit_disposition ON TABLE reorg_investor TYPE string DEFAULT 'held'");
    expect(sql).toContain("['held', 'applied_to_investment', 'forfeited_to_estate', 'refunded']");
    expect(sql).toContain("deposit_disposition_amount ON TABLE reorg_investor TYPE number DEFAULT 0 ASSERT $value >= 0");
    expect(sql).toContain("MIGRATE EXISTING ROWS AS deposit_disposition_085 USING 'held'");
    expect(sql).toContain("MIGRATE EXISTING ROWS AS deposit_disposition_amount_085 USING 0");
    expect(sql).toContain("deposit_disposition_note ON TABLE reorg_investor TYPE option<string>");
    expect(sql).toContain("string::len($value) <= 1000");
    expect(sql).toContain("linked_estate_asset_id ON TABLE reorg_investor TYPE option<record<estate_asset>>");
    expect(sql).not.toMatch(/(?:DEFINE|ALTER) TABLE reorg_investor/u);
  });

  test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1")("公司 fork：084 存量数据升级至 085 及重复回放", async () => {
    const scripts = await loadTemplateScripts({ oidcJwksUrl: "https://issuer.example.test/jwks.json" });
    const upgrade = scripts.find(({ version }) => version === 85)!;
    const sql = [
      ...scripts.filter(({ version }) => version < 85).map((script) => script.sql),
      `CREATE bankruptcy_case:current SET case_name = '存量重整', procedure_type = 'reorganization',
        procedure_conversions = [{ from: 'pre_reorganization', to: 'reorganization', converted_at: '2026-02-02' }];
      CREATE reorg_investor:legacy SET investor_name = '存量投资人', deposit_amount = 20;`,
      upgrade.sql,
      `UPDATE bankruptcy_case:current SET supplement_fee_standard = '每件 2,000 元',
        procedure_conversions = array::append(procedure_conversions, { from: 'reorganization', to: 'liquidation', converted_at: '2026-03-03',
          reorg_snapshot: { captured_at: '2026-03-03T00:00:00.000Z', group_summaries: { groups: [{ group: 'ordinary', total_amount: 20 }] } } });
      CREATE reorg_investor:handled SET investor_name = '已处置投资人', deposit_amount = 10,
        deposit_disposition = 'refunded', deposit_disposition_amount = 10;`,
      upgrade.sql,
      `LET $case = SELECT * FROM ONLY bankruptcy_case:current;
      LET $investor = SELECT * FROM ONLY reorg_investor:legacy;
      IF $case.supplement_fee_standard != '每件 2,000 元' OR $case.procedure_conversions[0].converted_at != '2026-02-02'
        OR $case.procedure_conversions[1].reorg_snapshot.group_summaries.groups[0].total_amount != 20
        OR $investor.deposit_amount != 20 OR $investor.deposit_disposition != 'held' OR $investor.deposit_disposition_amount != 0
        OR reorg_investor:handled.deposit_disposition != 'refunded' OR reorg_investor:handled.deposit_disposition_amount != 10 {
        THROW '085 replay did not preserve the expected history and ledger';
      };
      RETURN '085 upgrade replay passed';`,
    ];
    const result = Bun.spawnSync([
      process.env.SURREAL_BINARY ?? join(homedir(), ".surrealdb", "surreal"),
      "sql", "--endpoint", "memory", "--allow-all", "--log", "none", "--json", "--hide-welcome",
      "--namespace", "main", "--database", "workspace_template_085",
    ], { stdin: Buffer.from(sql.map((part) => part.replace(/^\s*--.*$/gmu, "").replace(/[\r\n]+/gu, " ")).join("\n") + "\n") });
    const output = result.stdout.toString();
    expect(output.match(/^.*(?:Parse error|There was a problem|An error occurred|Cannot change field).*$/gmu) ?? []).toEqual([]);
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(output).toContain("085 upgrade replay passed");
  }, 30_000);
});
