// AI workflow 终态告警生产验证（手动项）：在 QA 工作区制造一次确定性的 failed 终态，
// 核验 workflow_run.terminal_alerted_at 认领。该测试故意不进入 all-including-write：
// 每次运行都会在 company/main ops_alert 产生真实告警/事故任务。
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { StringRecordId, Surreal } from "surrealdb";
import { suspendPathKeyFromState } from "@surreal-ck/shared/chat-write-fence";
import { qaEnv } from "../helpers/env";
import { skipUnlessWrite, test } from "../helpers/session";

type WorkflowRunRow = {
  status?: unknown;
  state?: unknown;
  terminal_alerted_at?: unknown;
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

function cloneState(value: unknown): Record<string, unknown> {
  const raw = typeof value === "string" ? JSON.parse(value) : value;
  const state = asRecord(raw);
  if (!state) throw new Error("workflow_run.state 不是对象");
  return JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
}

function suspendedStepResults(state: Record<string, unknown>): Array<Record<string, unknown>> {
  const context = asRecord(state.context);
  if (!context) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const value of Object.values(context)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      const row = asRecord(item);
      if (row?.status === "suspended" && row.suspendPayload !== undefined) out.push(row);
    }
  }
  return out;
}

async function readRun(db: Surreal, runId: string): Promise<WorkflowRunRow | undefined> {
  const rows = await db.query<[WorkflowRunRow[]]>(
    `SELECT status, state, terminal_alerted_at FROM workflow_run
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
  return typeof value === "string" ? value : null;
}

test.beforeEach(() => skipUnlessWrite());

test("ai-terminal-alert: QA 工作区制造 failed 终态并核验恰好一次告警认领", async ({ authedPage }, testInfo) => {
  test.setTimeout(300_000);
  const env = qaEnv();
  // GitHub repo/environment variables 对 qa-acceptance 不一定可见；端点本身是公开拓扑，
  // 仍经 assertTrustedSurrealUrl 固定校验，避免把 QA 票据发往调用方可控地址。
  const surrealUrl = assertTrustedSurrealUrl(process.env.QA_SURREAL_URL || "wss://data.maplayer.top/rpc");
  await authedPage.waitForTimeout(2_000);

  const token = await authedPage.evaluate(() => sessionStorage.getItem("oidc.access_token"));
  if (!token) throw new Error("登录后会话存储无 oidc.access_token");
  const claims = decodeJwtPayload(token);
  // workspace scope token 只携带 db/ac；生产 namespace 固定为 main，连接前显式核验。
  const namespace = typeof claims.ns === "string" && claims.ns ? claims.ns : "main";
  const database = typeof claims.db === "string" ? claims.db : "";
  if (namespace !== "main" || !database) throw new Error("QA access token 缺少生产 workspace db 绑定");

  const db = new Surreal();
  let runId = "";
  let fixturePrefix = "";
  try {
    await db.connect(surrealUrl, { reconnect: false });
    await db.use({ namespace, database });
    await db.authenticate(token);

    // composerMode=resource-search 是确定性单步 plan。种两条 imported 资源：
    // query 五个空格分词里只命中 zxqaalpha/zxqabeta 两个，最高分固定落在 candidates 区间
    // （即使向量分满分也低于 hit 阈值），从而不依赖 LLM 分类或写提案即可得到 suspend。
    const fixtureSuffix = Date.now().toString(36);
    fixturePrefix = `qa-terminal-alert-${fixtureSuffix}`;
    for (const item of ["a", "b"] as const) {
      await db.query("CREATE ONLY $id CONTENT $content;", {
        id: new StringRecordId(`resource_item:qa_terminal_alert_${fixtureSuffix}_${item}`),
        content: {
          resource_type: "generic_note",
          title: `zxqaalpha zxqabeta terminal fixture ${item}`,
          summary: "zxqaalpha zxqabeta",
          evidence: [{ text: "zxqaalpha zxqabeta", order: 0 }],
          tags: [],
          structured_payload: {},
          quality: "imported",
          content_hash: `${fixturePrefix}-${item}`,
          evidence_hash: `${fixturePrefix}-${item}-evidence`,
          source_hash: `${fixturePrefix}-${item}-source`,
        },
      });
    }
    const fixtureRows = await db.query<[Array<{ id: unknown }>]>(
      `SELECT id FROM resource_item
        WHERE type::is_string(content_hash) AND string::starts_with(content_hash, $prefix);`,
      { prefix: fixturePrefix },
    );
    if ((fixtureRows[0] ?? []).length !== 2) throw new Error("resource candidate fixture 写入后不可见，停止以避免无效 AI run");

    const marker = `zz${fixtureSuffix}`;
    const start = await fetch(`${env.baseUrl}/api/chat`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        message: `${marker} zxqaalpha zxqabeta zxqagamma zxqadelta`,
        composerMode: "resource-search",
        idempotencyKey: `qa-terminal-alert-${fixtureSuffix}`,
      }),
    });
    if (!start.ok) throw new Error(`/api/chat HTTP ${start.status}`);
    const started = await start.json() as { runId?: unknown };
    if (typeof started.runId !== "string" || !started.runId) throw new Error("/api/chat 未返回 runId");
    runId = started.runId;

    const suspendDeadline = Date.now() + 180_000;
    let row: WorkflowRunRow | undefined;
    while (Date.now() < suspendDeadline) {
      row = await readRun(db, runId);
      if (row?.status === "suspended" && row.state !== undefined) break;
      if (row && ["failed", "cancelled", "canceled"].includes(String(row.status))) {
        throw new Error(`run 在注入前已到终态 ${String(row.status)}`);
      }
      await authedPage.waitForTimeout(1_500);
    }
    if (row?.status !== "suspended" || row.state === undefined) {
      throw new Error(`180s 内未形成 suspended workflow_run，无法注入确定性失败（最后读数 status=${row ? String(row.status) : "row-missing"}）`);
    }

    const state = cloneState(row.state);
    const suspendKey = suspendPathKeyFromState({ state });
    if (!suspendKey) throw new Error("suspended 快照缺 suspendKey");
    const suspended = suspendedStepResults(state).at(-1);
    if (!suspended) throw new Error("suspended 快照缺 suspendPayload");

    // 故障注入：保持 Mastra suspendPayload schema 合法，但把恢复决策引到一条不存在的资源。
    // 该资源不属于 research_session.created_resources（或在无授权研究窗口时读取不到），resume 确定性抛错，由 Mastra 引擎持久化 failed 终态。
    suspended.suspendPayload = {
      kind: "manual-research",
      suspendKey,
      sessionId: "research_session:qa_terminal_alert_missing",
      workspaceId: database,
      query: "qa-terminal-alert",
      resourceType: "generic_note",
    };
    await db.query(
      `UPDATE workflow_run SET state = $state
        WHERE run_id = $runId AND workflow_name = "routerWorkflow" AND owner_user = fn::current_user();`,
      { runId, state },
    );

    const resume = await fetch(`${env.baseUrl}/api/chat/runs/${encodeURIComponent(runId)}/resume`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        runId,
        suspendKey,
        decision: { kind: "manual-research-completed", resourceIds: ["resource_item:qa_terminal_alert_missing"] },
      }),
    });
    if (!resume.ok) throw new Error(`resume HTTP ${resume.status}`);

    const terminalDeadline = Date.now() + 90_000;
    let terminal: WorkflowRunRow | undefined;
    while (Date.now() < terminalDeadline) {
      terminal = await readRun(db, runId);
      if (terminal && ["failed", "cancelled", "canceled"].includes(String(terminal.status))) break;
      await authedPage.waitForTimeout(1_000);
    }
    expect(terminal?.status, "注入的资源缺失错误应使 workflow_run 落 failed 终态").toBe("failed");
    expect(iso(terminal?.terminal_alerted_at), "终态后 terminal_alerted_at 应被原子认领").not.toBeNull();

    const evidence = {
      check: "ai-terminal-alert",
      workspace: database,
      runId,
      status: terminal?.status,
      terminalAlertedAt: iso(terminal?.terminal_alerted_at),
      expectedAlertKey: `ai-workflow-run-terminal:${database}:${runId}:${String(terminal?.status)}`,
      note: "告警内容由服务端 payload 单测约束；本证据不复制 workflow state 或用户消息。",
    };
    await writeFile(testInfo.outputPath("ai-terminal-alert-evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    console.log(`AI_TERMINAL_ALERT workspace=${database} runId=${runId} status=${String(terminal?.status)} claimed=${iso(terminal?.terminal_alerted_at)}`);
  } finally {
    if (fixturePrefix) {
      await db.query("DELETE resource_item WHERE type::is_string(content_hash) AND string::starts_with(content_hash, $prefix);", { prefix: fixturePrefix }).catch(() => undefined);
    }
    await db.close().catch(() => undefined);
  }
});
