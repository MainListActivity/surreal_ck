// AI workflow 取消终态告警生产验证（手动项）：在 QA 工作区制造一次确定性的 canceled 终态，
// 核验 workflow_run.terminal_alerted_at 认领。该测试故意不进入 all-including-write：
// 每次运行都会在 company/main ops_alert 产生真实告警/事故任务。
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { Surreal } from "surrealdb";
import { qaEnv } from "../helpers/env";
import { skipUnlessWrite, test } from "../helpers/session";

type WorkflowRunRow = {
  status?: unknown;
  state?: unknown;
  terminal_alerted_at?: unknown;
  terminal_alert_delivered_at?: unknown;
};

function decodeJwtPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  if (!part) throw new Error("QA access token 不是 JWT");
  const base64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  const parsed = JSON.parse(Buffer.from(base64, "base64").toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("QA access token claims 形状错误");
  return parsed as Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function readRun(db: Surreal, runId: string): Promise<WorkflowRunRow | undefined> {
  const rows = await db.query<[WorkflowRunRow[]]>(
    `SELECT status, state, terminal_alerted_at, terminal_alert_delivered_at FROM workflow_run
      WHERE run_id = $runId AND workflow_name = "routerWorkflow"
      AND owner_user = fn::current_user() LIMIT 1;`,
    { runId },
  );
  return rows[0]?.[0];
}

function assertTrustedSurrealUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "wss:" || url.hostname !== "data.maplayer.top" || url.pathname !== "/rpc") {
    throw new Error("QA_SURREAL_URL 不是可信生产 SurrealDB /rpc 端点，停止以避免票据外发");
  }
  return url.toString();
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  // surrealdb SDK 的 datetime 是带纳秒的 DateTime 值对象，不是 JS Date/string。
  if (value && typeof value === "object" && "toISOString" in value && typeof value.toISOString === "function") {
    return value.toISOString() as string;
  }
  return null;
}


function redactedShape(value: unknown, depth = 0): unknown {
  if (value == null) return value;
  if (typeof value === "string") return { type: "string", length: value.length };
  if (typeof value === "number" || typeof value === "boolean") return { type: typeof value };
  if (Array.isArray(value)) {
    return {
      type: "array", length: value.length,
      sample: depth < 2 ? value.slice(0, 4).map((item) => redactedShape(item, depth + 1)) : [],
    };
  }
  if (typeof value === "object") {
    if ("toISOString" in value && typeof value.toISOString === "function") return { type: "datetime" };
    if (depth >= 2) return { type: "object", keys: Object.keys(value).length };
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => [key, redactedShape(item, depth + 1)]));
  }
  return { type: typeof value };
}

type FenceRow = {
  run_id?: unknown;
  suspend_path?: unknown;
  suspend_kind?: unknown;
  status?: unknown;
  owner_user?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
};

async function readFenceDiagnostics(db: Surreal, runId: string): Promise<Array<Record<string, unknown>>> {
  const rows = await db.query<[FenceRow[]]>(
    `SELECT run_id, suspend_path, suspend_kind, status, owner_user, created_at, updated_at
      FROM chat_write_fence WHERE run_id = $runId ORDER BY created_at LIMIT 10;`,
    { runId },
  );
  return (rows[0] ?? []).map((row) => ({
    suspendPath: typeof row.suspend_path === "string" ? row.suspend_path : null,
    suspendKind: typeof row.suspend_kind === "string" ? row.suspend_kind : null,
    status: typeof row.status === "string" ? row.status : null,
    ownerUser: row.owner_user == null ? null : String(row.owner_user),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }));
}

type SheetRow = {
  id: unknown;
  workbook?: unknown;
  workbook_name?: unknown;
  label?: unknown;
  table_name?: unknown;
  column_defs?: unknown;
};

function primitive(value: unknown): boolean {
  return value == null || ["string", "number", "boolean"].includes(typeof value);
}

test.beforeEach(() => skipUnlessWrite());

test("ai-terminal-cancel: QA 工作区制造 canceled 终态并核验告警投递", async ({ authedPage }, testInfo) => {
  test.setTimeout(810_000);
  const env = qaEnv();
  // GitHub repo/environment variables 对 qa-acceptance 不一定可见；端点本身是公开拓扑，
  // 仍经 assertTrustedSurrealUrl 固定校验，避免把 QA 票据发往调用方可控地址。
  const surrealUrl = assertTrustedSurrealUrl(process.env.QA_SURREAL_URL || "wss://data.maplayer.top/rpc");
  const loginToken = await authedPage.evaluate(() => sessionStorage.getItem("oidc.access_token"));
  if (!loginToken) throw new Error("登录后会话存储无 oidc.access_token");
  if (!env.workspaceSlug) throw new Error("缺少 QA_WORKSPACE_SLUG，不能确定 QA workspace scope");
  const switched = await fetch(`${env.baseUrl}/api/session/switch-workspace`, {
    method: "POST",
    headers: { authorization: `Bearer ${loginToken}`, "content-type": "application/json" },
    body: JSON.stringify({ workspaceSlug: env.workspaceSlug }),
  });
  if (!switched.ok) throw new Error(`switch-workspace HTTP ${switched.status}`);
  const switchedBody = await switched.json() as { accessToken?: unknown };
  if (typeof switchedBody.accessToken !== "string") throw new Error("switch-workspace 未返回 accessToken");
  const token = switchedBody.accessToken;
  const claims = decodeJwtPayload(token);
  // workspace scope token 只携带 db/ac；生产 namespace 固定为 main，连接前显式核验。
  const namespace = typeof claims.ns === "string" && claims.ns ? claims.ns : "main";
  const database = typeof claims.db === "string" ? claims.db : "";
  if (namespace !== "main" || !database) throw new Error("QA access token 缺少生产 workspace db 绑定");

  const db = new Surreal();
  const fixtureSuffix = Date.now().toString(36);
  const createdRows: unknown[] = [];
  let runId = "";
  try {
    await db.connect(surrealUrl, { reconnect: false });
    // token 自带 workspace scope；authenticate 即落到目标 db，避免先以 guest use。
    await db.authenticate(token);

    // 终态认领依赖 099 迁移真正落到该 workspace。若旧配额门阻断连续迁移，
    // 只验应用哈希会造成假绿预期；这里先读 schema 事实，缺失时在任何 AI 告警前失败。
    const versionRows = await db.query<[Array<{ version?: unknown }>]>("SELECT version FROM schema_version:current;");
    const tableInfo = await db.query<[Record<string, unknown>]>("INFO FOR TABLE workflow_run;");
    const fields = asRecord(tableInfo[0]?.fields) ?? {};
    const schemaVersion = typeof versionRows[0]?.[0]?.version === "number" ? versionRows[0][0].version : 0;
    const terminalFieldDefined = Object.hasOwn(fields, "terminal_alerted_at");
    const deliveryFieldDefined = Object.hasOwn(fields, "terminal_alert_delivered_at");
    console.log(`AI_TERMINAL_ALERT_SCHEMA workspace=${database} version=${schemaVersion} terminalField=${terminalFieldDefined ? "defined" : "missing"} deliveryField=${deliveryFieldDefined ? "defined" : "missing"}`);
    if (!terminalFieldDefined || !deliveryFieldDefined) {
      throw new Error(`workflow_run 终态告警字段未落到 QA workspace（schema_version=${schemaVersion}），不能验证服务端告警认领/投递`);
    }

    // 事件必须在 /api/chat 之前定义：workflow 从启动到建 fence 通常只有几秒，等拿到
    // runId 再定义会稳定错过。QA 工作区专用；再用 owner_user 限定到本测试账号，避免碰同库其它 run。
    const ownerRows = await db.query<[unknown]>("RETURN fn::current_user().id;");
    const ownerRaw = ownerRows[0];
    const ownerText = String(Array.isArray(ownerRaw) ? ownerRaw[0] : ownerRaw);
    const ownerMatch = /^user:([A-Za-z0-9_-]{1,80})$/.exec(ownerText);
    if (!ownerMatch) throw new Error("QA 当前用户 record id 形状异常，停止注入");
    const ownerKey = ownerMatch[1];
    await db.query("REMOVE EVENT qa_terminal_cancel_probe ON TABLE chat_write_fence;").catch(() => undefined);
    await db.query(
      `DEFINE EVENT qa_terminal_cancel_probe ON TABLE chat_write_fence
       WHEN $event = "CREATE" AND $after.owner_user = type::record("user", "${ownerKey}") THEN (sleep(35s));`,
    );

    // 选一个已有工作簿行作为「当前选中行」。显式 edit + analyzeRow 是生产支持的
    // write-confirm suspend 主路径；不依赖平台语料是否有命中，也不依赖分类器随机性
    // （write-intent guard 会把显式写回收进 row-analysis）。
    const sheets = await db.query<[SheetRow[]]>(
      `SELECT id, workbook, workbook.name AS workbook_name, label, table_name, column_defs FROM sheet LIMIT 50;`,
    );
    let target: {
      workbookId: string;
      workbookName: string;
      sheetId: string;
      sheetLabel: string;
      tableName: string;
      recordId: string;
      fieldKey: string;
      fieldLabel: string;
      visibleValues: Record<string, unknown>;
    } | undefined;
    for (const sheet of sheets[0] ?? []) {
      const tableName = typeof sheet.table_name === "string" ? sheet.table_name : "";
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(tableName)) continue;
      const columns = (Array.isArray(sheet.column_defs) ? sheet.column_defs : [])
        .map((item) => asRecord(item))
        .filter((item): item is Record<string, unknown> => Boolean(item));
      const editable = columns.filter((column) => {
        const key = typeof column.key === "string" ? column.key : "";
        const type = typeof column.field_type === "string" ? column.field_type : column.fieldType;
        return key && /^[a-z][a-z0-9_]{0,62}$/.test(key)
          && !["id", "workspace", "created_by", "created_at", "updated_at"].includes(key)
          && typeof type === "string" && !["reference", "unknown"].includes(type);
      });
      const fieldTypeOf = (column: Record<string, unknown>) =>
        typeof column.field_type === "string" ? column.field_type : column.fieldType;
      const field = editable.find((column) => fieldTypeOf(column) === "text") ?? editable[0];
      if (!field) continue;
      const rows = await db.query<[Array<Record<string, unknown>>]>(`SELECT * FROM ${tableName} LIMIT 1;`);
      let record: Record<string, unknown> | undefined = rows[0]?.[0];
      const fieldKey = String(field.key);
      if (!record?.id) {
        // QA 合成工作区常有表结构但无业务行。实体表为 SCHEMALESS，按列定义种一行
        // 显式 QA 夹具，验后在 finally 删除；不使用真实用户数据。
        const created = await db.query<[unknown]>(
          `CREATE ONLY ${tableName} CONTENT $content RETURN AFTER;`,
          { content: { [fieldKey]: `qa-terminal-${fixtureSuffix}` } },
        );
        const first = created[0];
        record = (Array.isArray(first) ? first[0] : first) as Record<string, unknown> | undefined;
        if (record?.id) createdRows.push(record.id);
      }
      if (!record?.id) continue;
      const visibleValues = Object.fromEntries(columns.slice(0, 8).flatMap((column) => {
        const key = typeof column.key === "string" ? column.key : "";
        return key && primitive(record[key]) ? [[key, record[key]]] : [];
      }));
      target = {
        workbookId: String(sheet.workbook),
        workbookName: typeof sheet.workbook_name === "string" && sheet.workbook_name ? sheet.workbook_name : "QA 工作簿",
        sheetId: String(sheet.id),
        sheetLabel: typeof sheet.label === "string" && sheet.label ? sheet.label : tableName,
        tableName,
        recordId: String(record.id),
        fieldKey,
        fieldLabel: typeof field.label === "string" && field.label ? field.label : fieldKey,
        visibleValues,
      };
      break;
    }
    if (!target) throw new Error("QA 工作区没有可用于 write-confirm suspend 的现有文本行");

    const marker = `zz${fixtureSuffix}`;
    const start = await fetch(`${env.baseUrl}/api/chat`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        message: `请直接调用 analyzeRow 工具，为当前选中记录的「${target.fieldLabel}」字段生成把值改为「${marker}」的提案。`,
        contextSnapshot: {
          uiLocale: "zh",
          route: { screen: "editor", workbookId: target.workbookId, sheetId: target.sheetId },
          workbook: { id: target.workbookId, name: target.workbookName },
          sheet: { id: target.sheetId, label: target.sheetLabel, tableName: target.tableName },
          selectedRow: { id: target.recordId, label: target.sheetLabel, visibleValues: target.visibleValues },
          contextHint: `${target.workbookName} / ${target.sheetLabel}`,
        },
        idempotencyKey: `qa-terminal-cancel-${fixtureSuffix}`,
      }),
    });
    if (!start.ok) throw new Error(`/api/chat HTTP ${start.status}`);
    const started = await start.json() as { runId?: unknown };
    if (typeof started.runId !== "string" || !started.runId) throw new Error("/api/chat 未返回 runId");
    runId = started.runId;
    console.log(`AI_TERMINAL_CANCEL_RUN workspace=${database} runId=${runId}`);

    // 取消注入已在 /api/chat 前按 owner_user 预定义；这里只记录其挂载完成。
    // registerSuspendFence 是 workflow 内非 persist query；30s 调用者查询超时触发
    // diag.fail → run.cancel()，不烧 CPU、不碰其它 run。event 在 finally 中删除。
    console.log(`AI_TERMINAL_CANCEL_EVENT workspace=${database} runId=${runId}`);

    // 生产 LLM/tool 路径可能数分钟才到 write-confirm；若一直未挂起，服务端 maxRunMs=10min
    // 会 abort input signal，router-chat 将该 signal 接到 run.cancel()。因此最长等到 12.5min：
    // 这验证的是生产真实取消链路，不靠直接改 workflow_run。
    const terminalDeadline = Date.now() + 750_000;
    let terminal: WorkflowRunRow | undefined;
    while (Date.now() < terminalDeadline) {
      terminal = await readRun(db, runId);
      // storage 先持久化终态快照，再原子认领 terminal_alerted_at；两行读之间存在毫秒级
      // 可见性窗口。验收的是终态后的告警认领，不是首次终态可见瞬间，因此等待两者同时成立。
      if (terminal && ["failed", "cancelled", "canceled"].includes(String(terminal.status)) && iso(terminal.terminal_alerted_at) && iso(terminal.terminal_alert_delivered_at)) break;
      await authedPage.waitForTimeout(1_000);
    }
    if (!["cancelled", "canceled"].includes(String(terminal?.status))) {
      const fence = await readFenceDiagnostics(db, runId).catch(() => []);
      console.log(`AI_TERMINAL_CANCEL_INCONCLUSIVE runId=${runId} status=${String(terminal?.status)} fence=${JSON.stringify(fence)} state=${JSON.stringify(redactedShape(terminal?.state))}`);
    }
    expect(["cancelled","canceled"], "fence 写入查询超时应触发 run.cancel 并落取消终态").toContain(String(terminal?.status));
    expect(iso(terminal?.terminal_alerted_at), "终态后 terminal_alerted_at 应被原子认领").not.toBeNull();
    expect(iso(terminal?.terminal_alert_delivered_at), "公司 ops_alert 写入 RPC 成功后应补 terminal_alert_delivered_at").not.toBeNull();

    const evidence = {
      check: "ai-terminal-cancel",
      workspace: database,
      runId,
      status: terminal?.status,
      terminalAlertedAt: iso(terminal?.terminal_alerted_at),
      terminalAlertDeliveredAt: iso(terminal?.terminal_alert_delivered_at),
      expectedAlertKey: `ai-workflow-run-terminal:${database}:${runId}:${String(terminal?.status)}`,
      note: "告警内容由服务端 payload 单测约束；本证据不复制 workflow state 或用户消息。",
    };
    await writeFile(testInfo.outputPath("ai-terminal-cancel-evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    console.log(`AI_TERMINAL_CANCEL workspace=${database} runId=${runId} status=${String(terminal?.status)} claimed=${iso(terminal?.terminal_alerted_at)} delivered=${iso(terminal?.terminal_alert_delivered_at)}`);
  } finally {
    await db.query("REMOVE EVENT qa_terminal_cancel_probe ON TABLE chat_write_fence;").catch(() => undefined);
    for (const id of createdRows) {
      await db.query("DELETE $id;", { id }).catch(() => undefined);
    }
    await db.close().catch(() => undefined);
  }
});
