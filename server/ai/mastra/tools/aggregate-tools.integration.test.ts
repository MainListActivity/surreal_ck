import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Surreal } from "surrealdb";
import { RequestContext } from "@mastra/core/request-context";
import { setExecutionContext } from "../execution-context";
import { aggregateRecordsTool } from "./aggregate-tools";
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
 * - fn::current_user() 在真实会话里可用（会话锚点记忆的会话键来源）。
 *
 * 运行：SURREAL_BINARY=$HOME/.surrealdb/surreal RUN_LOCAL_SURREALDB_ROW_ANALYSIS_TOOLS_TESTS=1 \
 *   bun test ./ai/mastra/tools/aggregate-tools.integration.test.ts --preload ./test/setup-env.ts
 */
const RUN_INTEGRATION = process.env.RUN_LOCAL_SURREALDB_ROW_ANALYSIS_TOOLS_TESTS === "1";
const localTest = test.skipIf(!RUN_INTEGRATION);
const surrealBinary = process.env.SURREAL_BINARY ?? "surreal";
const namespace = "main";
const database = "ws_row_analysis_tools_test";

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
    -- 与 shared/sql/workspace-template/009-fn-current-user.surql 同定义：
    -- 会话锚点记忆的会话键来源（工作区库迁移后才有这个函数）。
    DEFINE FUNCTION OVERWRITE fn::current_user() -> option<record<user>> {
        IF $auth != NONE {
            RETURN $auth.id;
        };
        IF $token != NONE AND $token.sub != NONE {
            RETURN (SELECT VALUE id FROM ONLY user WHERE subject = $token.sub LIMIT 1);
        };
        RETURN NONE;
    } PERMISSIONS FULL;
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

  localTest("fn::current_user() 在工作区库里可用（会话锚点记忆的会话键来源）", async () => {
    if (!db) throw new Error("integration database not initialized");
    // root 维护连接没有 $auth/$token → 函数返回 NONE（不是错误）。
    // 真实工作区会话（participant / admin JWT）才返回 user record id。
    const result = await db.query("RETURN fn::current_user()");
    const value = Array.isArray(result) && Array.isArray(result[0]) ? result[0][0] : undefined;
    expect(value === undefined || value === null).toBe(true);
  });
});
