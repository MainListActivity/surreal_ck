import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { RecordId, StringRecordId, Surreal, Table } from "surrealdb";
import { RequestContext } from "@mastra/core/request-context";
import type { AiContextSnapshot, WorkbookTemplateFieldDef, WorkbookTemplateSampleRecord } from "@surreal-ck/shared";
import { calculateClaimsDistribution, DISTRIBUTION_SHEET_COLUMNS } from "@surreal-ck/shared/claims-distribution";
import { ENTITY_TABLE_MEMBER_PERMISSIONS } from "@surreal-ck/shared/entity-table-permissions";
import { buildSurrealFieldSchema, gridColumnToStoredDef, storedColumnToDTO } from "@surreal-ck/shared/field-schema";
import { loadTemplatePackScripts } from "@surreal-ck/shared/template-packs";
import { createRowAnalysisAgent } from "../agents/row-analysis-agent";
import { setExecutionContext } from "../execution-context";
import { readSessionMemory, rememberAnswer, resolveSessionKey, selectReferralAnchor } from "../session/ai-session-memory";
import { makeAgentExecutor } from "../workflows/agent-executor";
import { aggregateRecordsTool } from "./aggregate-tools";
import { findRecordsTool } from "./row-analysis-tools";
import {
  BANKRUPTCY_CLAIM_COLUMNS,
  BANKRUPTCY_CLAIMS,
  BANKRUPTCY_CREDITORS,
  EXPECTED_REVIEW_STATUS_GROUPS,
  TOTAL_DECLARED_AMOUNT,
} from "./fixtures/bankruptcy-claims";

/**
 * 针对公司 fork 的真实回归（JJI-011 / JJI-010）：
 * - aggregateRecords 的计数/有界扫描/分组聚合在 fork 上返回真实结果（12 条 / 7,481,000 元）；
 * - 按债权人分组时给出的是债权人名称而不是裸记录 id；
 * - 两个工作区的真实 RECORD 会话即使有相同用户 ID，也各自保留会话记忆。
 *
 * 运行：SURREAL_BINARY=$HOME/.surrealdb/surreal RUN_LOCAL_SURREALDB_ROW_ANALYSIS_TOOLS_TESTS=1 \
 *   bun test ./ai/mastra/tools/aggregate-tools.integration.test.ts --preload ./test/setup-env.ts
 */
const RUN_INTEGRATION = process.env.RUN_LOCAL_SURREALDB_ROW_ANALYSIS_TOOLS_TESTS === "1";
const localTest = test.skipIf(!RUN_INTEGRATION);
const surrealBinary = process.env.SURREAL_BINARY ?? join(homedir(), ".surrealdb", "surreal");
const namespace = "main";
const database = "ws_row_analysis_tools_test";

// 与 shared/sql/workspace-template/009-fn-current-user.surql 同定义。
const currentUserFunctionSql = `
  DEFINE FUNCTION OVERWRITE fn::current_user() -> option<record<user>> {
      IF $auth != NONE {
          RETURN $auth.id;
      };
      IF $token != NONE AND $token.sub != NONE {
          RETURN (SELECT VALUE id FROM ONLY user WHERE subject = $token.sub LIMIT 1);
      };
      RETURN NONE;
  } PERMISSIONS FULL;
`;

let endpoint = "";
let workingDirectory = "";
let server: ReturnType<typeof Bun.spawn> | undefined;
let db: Surreal | undefined;

async function allocatePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      if (!address || typeof address === "string") {
        listener.close();
        reject(new Error("failed to allocate SurrealDB port"));
        return;
      }
      listener.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

async function waitUntilReady(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const probe = Bun.spawn([surrealBinary, "is-ready", "--endpoint", endpoint], {
      stdout: "ignore",
      stderr: "ignore",
    });
    if (await probe.exited === 0) return;
    await Bun.sleep(100);
  }
  throw new Error("local SurrealDB did not become ready");
}

/** 样例数据落库：债权人 6 条 + 债权申报 12 条（引用列存真实 record id）。 */
async function seedClaims(): Promise<void> {
  if (!db) throw new Error("integration database not initialized");
  const creditorStatements = BANKRUPTCY_CREDITORS.map((creditor) => `
    CREATE ${creditor.id} CONTENT {
      creditor_name: ${JSON.stringify(creditor.creditor_name)},
      identity_type: ${JSON.stringify(creditor.identity_type)}
    };`).join("\n");
  const claimStatements = BANKRUPTCY_CLAIMS.map((claim) => {
    const [table, key] = claim.creditor.split(":");
    return `
    CREATE ${claim.id} CONTENT {
      creditor: type::record(${JSON.stringify(table)}, ${JSON.stringify(key)}),
      declared_amount: ${claim.declared_amount},
      ${claim.interest_amount === undefined ? "" : `interest_amount: ${claim.interest_amount},`}
      claim_nature: ${JSON.stringify(claim.claim_nature)},
      declared_date: d"${claim.declared_date}",
      review_status: ${JSON.stringify(claim.review_status)},
      ${claim.reviewed_amount === undefined ? "" : `reviewed_amount: ${claim.reviewed_amount},`}
    };`;
  }).join("\n");
  await db.query(`
    DEFINE NAMESPACE IF NOT EXISTS ${namespace};
    DEFINE DATABASE IF NOT EXISTS ${database};
    DEFINE TABLE sheet SCHEMALESS;
    DEFINE TABLE ent_claims_creditors SCHEMALESS;
    DEFINE TABLE ent_claims SCHEMALESS;
    DEFINE TABLE user SCHEMALESS;
    ${currentUserFunctionSql}
    CREATE sheet:claims SET
      table_name = "ent_claims",
      column_defs = ${JSON.stringify(BANKRUPTCY_CLAIM_COLUMNS)};
    ${creditorStatements}
    ${claimStatements}
  `);
}

beforeAll(async () => {
  if (!RUN_INTEGRATION) return;
  workingDirectory = await mkdtemp(join(tmpdir(), "surreal-ck-row-analysis-"));
  const port = await allocatePort();
  endpoint = `ws://127.0.0.1:${port}`;
  server = Bun.spawn([
    surrealBinary,
    "start",
    "--no-banner",
    "--log",
    "none",
    "--bind",
    `127.0.0.1:${port}`,
    "--user",
    "root",
    "--pass",
    "root",
    `rocksdb:${join(workingDirectory, "data")}`,
  ], {
    cwd: workingDirectory,
    stdout: "ignore",
    stderr: "pipe",
  });
  await waitUntilReady();

  db = new Surreal();
  await db.connect(`${endpoint}/rpc`, {
    authentication: { username: "root", password: "root" },
    namespace,
    database,
  });
  await seedClaims();
});

afterAll(async () => {
  await db?.close();
  server?.kill();
  if (server) await server.exited;
  if (workingDirectory) {
    await rm(workingDirectory, { force: true, recursive: true });
  }
});

function ctxWithSession(session: Surreal): { requestContext: RequestContext } {
  const requestContext = new RequestContext();
  setExecutionContext(requestContext, { surrealSession: session });
  return { requestContext };
}

type AggregateToolResult = {
  totalRows: number;
  scannedRows: number;
  truncated: boolean;
  coverage: "full" | "partial";
  coverageNotice: string;
  groups: Array<{ key: string; label: string; records: number; sums: Record<string, number> }>;
  totals: Record<string, number>;
};

async function runAggregate(input: {
  sheetId: string;
  groupBy: string;
  valueFields?: string[];
  scanLimit?: number;
}): Promise<AggregateToolResult> {
  if (!db) throw new Error("integration database not initialized");
  const execute = aggregateRecordsTool.execute as unknown as (
    input: typeof input,
    ctx: { requestContext: RequestContext },
  ) => Promise<AggregateToolResult>;
  return await execute(input, ctxWithSession(db));
}

describe("aggregateRecords against local SurrealDB fork", () => {
  localTest("12 条 5 类审查状态：全表聚合返回 12 条与 7,481,000 元", async () => {
    const result = await runAggregate({ sheetId: "sheet:claims", groupBy: "审查状态" });

    expect(result.totalRows).toBe(12);
    expect(result.scannedRows).toBe(12);
    expect(result.truncated).toBe(false);
    expect(result.coverage).toBe("full");
    expect(result.totals.declared_amount).toBe(TOTAL_DECLARED_AMOUNT);
    expect(result.groups).toHaveLength(5);
    const byKey = new Map(result.groups.map((group) => [group.key, group]));
    for (const expected of EXPECTED_REVIEW_STATUS_GROUPS) {
      expect(byKey.get(expected.key)?.records).toBe(expected.records);
      expect(byKey.get(expected.key)?.sums.declared_amount).toBe(expected.declared_amount);
    }
  });

  localTest("扫描上限截断时如实报 partial 与「仅覆盖 N/M 条」", async () => {
    const result = await runAggregate({ sheetId: "sheet:claims", groupBy: "审查状态", scanLimit: 5 });
    expect(result.totalRows).toBe(12);
    expect(result.scannedRows).toBe(5);
    expect(result.truncated).toBe(true);
    expect(result.coverage).toBe("partial");
    expect(result.coverageNotice).toContain("部分结果（仅覆盖 5/12 条）");
  });

  localTest("先汇总全部审查状态，再按缺失审定金额定位记录（0 元不算缺失）", async () => {
    if (!db) throw new Error("integration database not initialized");
    await db.query(`
      UPDATE ent_claims:c08 SET reviewed_amount = 0;
      UPDATE ent_claims:c02 SET reviewed_amount = NULL;
      UPDATE ent_claims:c12 SET reviewed_amount = "";
    `);
    try {
      const result = await runAggregate({
        sheetId: "sheet:claims", groupBy: "审查状态", valueFields: ["申报金额", "审定金额"],
      });
      expect(result.totalRows).toBe(12);
      expect(result.groups.reduce((sum, group) => sum + group.records, 0)).toBe(12);
      expect(result.totals).toEqual({ declared_amount: TOTAL_DECLARED_AMOUNT, reviewed_amount: 2585000 });

      const execute = findRecordsTool.execute as unknown as (
        input: { sheetId: string; field: string; match: "is_missing" },
        ctx: { requestContext: RequestContext },
      ) => Promise<{ matches: Array<{ id: string }>; truncated: boolean }>;
      const missing = await execute(
        { sheetId: "sheet:claims", field: "审定金额", match: "is_missing" },
        ctxWithSession(db),
      );
      expect(missing.matches.map(({ id }) => id).sort()).toEqual([
        "ent_claims:c01", "ent_claims:c02", "ent_claims:c04", "ent_claims:c05",
        "ent_claims:c09", "ent_claims:c10", "ent_claims:c12",
      ]);
      expect(missing.truncated).toBe(false);
    } finally {
      await db.query("UPDATE [ent_claims:c02, ent_claims:c08, ent_claims:c12] UNSET reviewed_amount");
    }
  });

  localTest("按债权人分组：给出债权人名称而不是裸记录 id（JJI-010）", async () => {
    const result = await runAggregate({
      sheetId: "sheet:claims",
      groupBy: "债权人",
      valueFields: ["申报金额"],
    });
    const labels = result.groups.map((group) => group.label);
    expect(labels).toContain("华辰建设有限公司");
    expect(labels).toContain("江州市税务局");
    expect(labels.every((label) => !label.includes(":"))).toBe(true);
    const huachen = result.groups.find((group) => group.label === "华辰建设有限公司");
    expect(huachen?.records).toBe(3);
    expect(huachen?.sums.declared_amount).toBe(3370000);
  });

  localTest("同一数值字段可以同时用于分组和求和", async () => {
    const result = await runAggregate({
      sheetId: "sheet:claims",
      groupBy: "申报金额",
      valueFields: ["申报金额"],
    });
    expect(result.scannedRows).toBe(12);
    expect(result.totals.declared_amount).toBe(TOTAL_DECLARED_AMOUNT);
    expect(result.groups.find((group) => group.key === "2800000")?.sums.declared_amount).toBe(2800000);
  });

  localTest("真实 RECORD 会话的用户 ID 相同时仍按 database 隔离", async () => {
    if (!db) throw new Error("integration database not initialized");
    const otherDatabase = "ws_row_analysis_tools_other";
    await db.query("DEFINE DATABASE ws_row_analysis_tools_other");
    expect(await resolveSessionKey(db)).toBeUndefined();

    const keys: string[] = [];
    for (const workspaceDatabase of [database, otherDatabase]) {
      await db.use({ namespace, database: workspaceDatabase });
      await db.query(`
        DEFINE TABLE IF NOT EXISTS user SCHEMALESS;
        ${currentUserFunctionSql}
        CREATE user:session_memory_test;
        DEFINE ACCESS session_memory_test ON DATABASE TYPE RECORD
          SIGNIN (SELECT * FROM ONLY user:session_memory_test)
          DURATION FOR SESSION 1h;
      `);
      const caller = new Surreal();
      try {
        await caller.connect(`${endpoint}/rpc`, {
          authentication: { namespace, database: workspaceDatabase, access: "session_memory_test", variables: {} },
          namespace,
          database: workspaceDatabase,
        });
        const key = await resolveSessionKey(caller);
        expect(key).toBe(`${workspaceDatabase}::user:session_memory_test`);
        expect(readSessionMemory(key)).toBeUndefined();
        rememberAnswer(key, workspaceDatabase);
        keys.push(key!);
      } finally {
        await caller.close();
      }
    }
    expect(keys.map((key) => readSessionMemory(key)?.lastAnswer)).toEqual([database, otherDatabase]);
  });
});

type StoredClaimsTemplate = {
  id: RecordId;
  sheet_defs: Array<{
    key: "creditors" | "claims";
    label: string;
    column_defs: WorkbookTemplateFieldDef[];
    sample_records: WorkbookTemplateSampleRecord[];
  }>;
};

const templateTables = { creditors: "ent_followup_creditors", claims: "ent_followup_claims" };
const templateWorkbookId = "workbook:followup";
const templateClaimsSheetId = "sheet:followup_claims";

// 与浏览器实例化模板时的 toRecordId 一样，通过 SDK 绑定把字符串写成 record 值。
const toRecordId = (id: string) => new StringRecordId(id);

async function seedBankruptcyTemplate(root: Surreal): Promise<StoredClaimsTemplate> {
  await root.query(`
    DEFINE TABLE workbook_template SCHEMALESS ${ENTITY_TABLE_MEMBER_PERMISSIONS};
    DEFINE TABLE workbook SCHEMALESS ${ENTITY_TABLE_MEMBER_PERMISSIONS};
    DEFINE TABLE sheet SCHEMALESS ${ENTITY_TABLE_MEMBER_PERMISSIONS};
    DEFINE TABLE user SCHEMALESS;
    ${currentUserFunctionSql}
    CREATE user:followup;
    DEFINE ACCESS followup ON DATABASE TYPE RECORD
      SIGNIN (SELECT * FROM ONLY user:followup) DURATION FOR SESSION 1h;
  `).collect();
  const [pack] = await loadTemplatePackScripts({ selectedPacks: ["bankruptcy-claims"] });
  if (!pack) throw new Error("未加载破产债权管理模板");
  await root.query(pack.sql).collect();
  const [[template]] = await root.query<[StoredClaimsTemplate[]]>("SELECT id, sheet_defs FROM workbook_template").collect();
  if (!template) throw new Error("破产债权管理模板未落库");

  await root.insert(new Table("workbook"), { id: toRecordId(templateWorkbookId), template: template.id });
  for (const sheet of template.sheet_defs) {
    const table = templateTables[sheet.key];
    const columnDefs = sheet.column_defs.map(({ reference_sheet_key, aliases: _aliases, ...column }) => ({
      ...column,
      ...(reference_sheet_key === "creditors" ? {
        reference_table: templateTables.creditors, reference_sheet_id: "sheet:followup_creditors",
      } : {}),
    }));
    const columns = columnDefs.map(storedColumnToDTO);
    const ddl = columns.map((column) => {
      const { fieldName, definition } = buildSurrealFieldSchema(column, columns);
      return `DEFINE FIELD ${fieldName} ON TABLE ${table} ${definition};`;
    });
    await root.query(`
      DEFINE TABLE ${table} SCHEMALESS ${ENTITY_TABLE_MEMBER_PERMISSIONS};
      DEFINE FIELD created_at ON TABLE ${table} TYPE datetime VALUE time::now() READONLY;
      DEFINE FIELD updated_at ON TABLE ${table} TYPE datetime VALUE time::now();
      ${ddl.join("\n")}
    `).collect();
    await root.insert(new Table("sheet"), {
      id: toRecordId(`sheet:followup_${sheet.key}`), workbook: toRecordId(templateWorkbookId),
      label: sheet.label, table_name: table, column_defs: columnDefs,
    });
    const records = sheet.sample_records.map(({ key, values }) => ({
      ...values,
      id: toRecordId(`${table}:${key}`),
      ...(sheet.key === "claims" ? {
        creditor: toRecordId(`${templateTables.creditors}:${(values.creditor as { record_key: string }).record_key}`),
      } : {}),
    }));
    await root.insert(new Table(table), records);
  }
  return template;
}

localTest("正式破产债权模板：真实检索缺失的 8 条记录，追问首条生成审查意见确认卡", async () => {
  if (!db) throw new Error("集成测试数据库未初始化");
  const templateDatabase = "ws_row_analysis_template_test";
  await db.query(`DEFINE DATABASE ${templateDatabase}`).collect();
  const fixture = new Surreal();
  const caller = new Surreal();
  try {
    await fixture.connect(`${endpoint}/rpc`, {
      namespace, database: templateDatabase, authentication: { username: "root", password: "root" },
    });
    const template = await seedBankruptcyTemplate(fixture);
    await fixture.query(`
      CREATE sheet:poll_summary SET workbook = workbook:followup, label = "会议表决统计",
        table_name = "ent_schema_poll", column_defs = [{ key: "result", label: "决议结果", field_type: "text", options: ["选项夹具乙"] }];
      CREATE sheet:ballots SET workbook = workbook:followup, label = "会议逐票明细",
        table_name = "ent_schema_ballot", column_defs = [{ key: "vote_amount", label: "票权金额", field_type: "decimal" }];
      CREATE sheet:distribution SET workbook = workbook:followup, label = "《破产财产分配测算》",
        table_name = "ent_schema_dist", column_defs = [{ key: "allocated_amount", label: "实发金额", field_type: "decimal" }];
      CREATE workbook:outside;
      CREATE sheet:outside SET workbook = workbook:outside, label = "其他工作簿表夹具",
        table_name = "ent_schema_outside", column_defs = [];
    `).collect();
    await caller.connect(`${endpoint}/rpc`, {
      namespace, database: templateDatabase,
      authentication: { namespace, database: templateDatabase, access: "followup", variables: {} },
    });
    const sessionKey = await resolveSessionKey(caller);
    expect(sessionKey).toBe(`${templateDatabase}::user:followup`);
    const firstId = `${templateTables.claims}:c01`;
    const [[selected]] = await caller.query<[[{ creditor: RecordId }]]>("SELECT creditor FROM $record", { record: toRecordId(firstId) }).collect();
    expect(selected?.creditor).toBeInstanceOf(RecordId);

    const userContext: AiContextSnapshot = {
      route: { screen: "editor", workbookId: templateWorkbookId, sheetId: templateClaimsSheetId },
      workbook: { id: templateWorkbookId, name: "破产债权管理台账" },
      sheet: { id: templateClaimsSheetId, label: "债权申报", tableName: templateTables.claims },
      selectedRow: { id: firstId, label: "华辰建设有限公司", visibleValues: { creditor: selected.creditor.toString() } },
      contextHint: "债权申报",
    };
    const suggestion = "待核实合同与签收单后审定";
    const followup = `为刚才指出的第一条缺失审定金额的记录生成写入备注的提案，拟写入内容为：${suggestion}`;
    const basis = "台账无「备注」列，此处的审查备注对应可编辑文本列「审查意见」。";
    const confirmation = "已生成审查意见提案，请确认写入。";
    // @ts-expect-error @mastra/core 1.36.0 的测试模型入口缺少声明文件
    const { MastraLanguageModelV2Mock } = await import("@mastra/core/test-utils/llm-mock");
    type FindOutput = { matches: Array<{ id: string; values: Record<string, unknown> }>; returned: number; truncated: boolean };
    let lookup: FindOutput | undefined;
    let followupPrompt = "";
    let step = 0;
    const model = new MastraLanguageModelV2Mock({
      doStream: async ({ prompt }: { prompt: unknown }) => {
        step += 1;
        const toolName = step === 1 ? "findRecords" : step === 3 ? "analyzeRow" : undefined;
        if (step === 3) followupPrompt = JSON.stringify(prompt);
        const input = step === 1
          ? { sheetId: templateClaimsSheetId, field: "审定金额", match: "is_missing" }
          : {
            workbookId: templateWorkbookId, sheetId: templateClaimsSheetId, recordId: firstId,
            suggestions: [{ field: "review_opinion", suggestedValue: suggestion, basis, confidence: "high" }],
          };
        const text = step === 2 ? lookup?.matches.map(({ values }, index) =>
          `${index + 1}. ${values.creditor}，申报金额 ${values.declared_amount} 元，${values.review_status}`).join("\n") : confirmation;
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              if (toolName) {
                controller.enqueue({ type: "tool-call", toolCallId: `步骤${step}`, toolName, input: JSON.stringify(input) });
              } else {
                controller.enqueue({ type: "text-start", id: "回答" });
                controller.enqueue({ type: "text-delta", id: "回答", delta: text });
                controller.enqueue({ type: "text-end", id: "回答" });
              }
              controller.enqueue({ type: "finish", finishReason: toolName ? "tool-calls" : "stop", usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } });
              controller.close();
            },
          }),
          warnings: [],
        };
      },
    });
    const executor = makeAgentExecutor(createRowAnalysisAgent({ provider: "openai", model: "集成测试模型" }, { model }), {
      ensureExplicitEditProposal: true,
      onToolCall: (call) => { if (call.toolName === "findRecords") lookup = call.result as FindOutput; },
    });
    const run = { shared: { userContext, confirmed: {} }, surrealSession: caller };
    const first = await executor({ ...run, taskText: "列出缺失审定金额的债权申报记录" });

    const claims = template.sheet_defs.find((sheet) => sheet.key === "claims")?.sample_records ?? [];
    const creditors = template.sheet_defs.find((sheet) => sheet.key === "creditors")?.sample_records ?? [];
    expect(claims).toHaveLength(12);
    expect(creditors).toHaveLength(6);
    const names = new Map(creditors.map(({ key, values }) => [key, values.creditor_name]));
    const missing = claims.filter(({ values }) => values.reviewed_amount === undefined);
    expect(missing).toHaveLength(8);
    expect(lookup).toMatchObject({ returned: 8, truncated: false });
    if (!lookup) throw new Error("真实检索工具未返回结果");
    expect(lookup.matches.map(({ id }) => id).sort()).toEqual(missing.map(({ key }) => `${templateTables.claims}:${key}`).sort());
    for (const { id, values } of lookup.matches) {
      const sample = missing.find(({ key }) => `${templateTables.claims}:${key}` === id);
      const reference = sample?.values.creditor as { record_key: string };
      expect(values.creditor).toBe(names.get(reference.record_key));
      expect(Object.keys(values)).not.toContain("id");
      expect(JSON.stringify(values)).not.toContain("ent_followup_");
    }
    expect(first.text.split("\n")).toHaveLength(8);
    expect(first.text).not.toContain("ent_followup_");
    const memory = readSessionMemory(sessionKey);
    expect(memory?.anchors.map(({ recordId }) => recordId)).toEqual(lookup.matches.map(({ id }) => id));
    expect(memory?.anchors[0]).toMatchObject({ recordId: firstId, label: "华辰建设有限公司 || 2800000 || 待审查" });
    expect(selectReferralAnchor(memory?.anchors ?? [], memory?.lastAnswer, followup)).toMatchObject({
      anchor: { recordId: firstId }, ambiguous: false,
    });

    const second = await executor({ ...run, taskText: followup });
    expect(followupPrompt).toContain("上一轮助手回复（仅供定位上一轮条目与上下文衔接，禁止原样复述）");
    expect(followupPrompt).toContain(first.text.split("\n")[0]);
    expect(followupPrompt).toContain("当前追问已唯一定位目标记录：华辰建设有限公司 || 2800000 || 待审查");
    expect(followupPrompt).toContain(`recordId=${firstId}`);
    expect(followupPrompt).toContain("当前工作簿全表 Schema");
    for (const metadata of ["会议表决统计", "会议逐票明细", "债权申报", "《破产财产分配测算》", "sheet:distribution", "allocated_amount", "实发金额"]) {
      expect(followupPrompt).toContain(metadata);
    }
    expect(followupPrompt).not.toContain("其他工作簿表夹具");
    expect(followupPrompt).not.toContain("选项夹具乙");
    expect(second.suspend).toMatchObject({ kind: "await-write-confirm", intent: {
      type: "row-patch-proposal", sheetId: templateClaimsSheetId, recordId: firstId,
      proposals: [{ field: "review_opinion", suggestedValue: suggestion, basis }],
    } });
    expect(second.text).toBe(confirmation);
    const [[original]] = await caller.query<[[{ review_opinion?: string }]]>(
      "SELECT review_opinion FROM $record", { record: toRecordId(firstId) },
    ).collect();
    expect(original?.review_opinion).toBeUndefined();
  } finally {
    await Promise.allSettled([caller.close(), fixture.close()]);
  }
}, 15_000);

localTest("《破产财产分配测算》8 业务列可被 aggregateRecords 按清偿顺位分组求和", async () => {
  if (!db) throw new Error("integration database not initialized");
  const dist = calculateClaimsDistribution({
    availableEstate: 350_000,
    bankruptcyCosts: 50_000,
    securedCollateralValue: 500_000,
    claims: [
      { creditorName: "华辰建设", identityCode: "91320100HC001X", claimNature: "有财产担保债权", confirmedAmount: 700_000 },
      { creditorName: "李某", identityCode: "320102198805120018", claimNature: "劳动债权", confirmedAmount: 150_000 },
      { creditorName: "普通甲", identityCode: "91320100PT002Y", claimNature: "普通债权", confirmedAmount: 300_000 },
      { creditorName: "盛达", identityCode: "92320100SD005N", claimNature: "劣后债权", confirmedAmount: 80_000 },
    ],
  });
  const tableName = "ent_dist_agg_test";
  const fieldDdl = DISTRIBUTION_SHEET_COLUMNS
    .map((column) => {
      const schema = buildSurrealFieldSchema(column, DISTRIBUTION_SHEET_COLUMNS);
      return `DEFINE FIELD IF NOT EXISTS ${schema.fieldName} ON TABLE ${tableName} ${schema.definition};`;
    })
    .join("\n");
  await db.query(`
    DEFINE TABLE IF NOT EXISTS ${tableName} SCHEMALESS;
    ${fieldDdl}
    CREATE sheet:dist_agg_test SET
      table_name = $tableName,
      column_defs = $columnDefs;
    FOR $row IN $rows {
      CREATE ${tableName} CONTENT $row;
    };
  `, {
    tableName,
    columnDefs: DISTRIBUTION_SHEET_COLUMNS.map(gridColumnToStoredDef),
    rows: dist.rows,
  });

  const result = await runAggregate({ sheetId: "sheet:dist_agg_test", groupBy: "清偿顺位" });
  expect(result.totalRows).toBe(5);
  expect(result.totals.confirmed_amount).toBe(1_230_000);
  expect(result.totals.allocated_amount).toBe(800_000); // 500k 担保 + 150k 职工 + 150k 普通
  expect(result.totals.unpaid_amount).toBe(430_000);
  const byTier = Object.fromEntries(result.groups.map((g) => [g.key, g]));
  expect(byTier["担保优先"]?.sums.allocated_amount).toBe(500_000);
  expect(byTier["第一顺位·职工"]?.sums.allocated_amount).toBe(150_000);
  expect(byTier["第三顺位·普通"]?.sums.allocated_amount).toBe(150_000);
  expect(byTier["劣后不予分配"]?.sums.allocated_amount).toBe(0);
});
