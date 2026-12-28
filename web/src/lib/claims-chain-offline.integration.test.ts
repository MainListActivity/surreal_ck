import { expect, test } from "bun:test";
import { ok } from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Surreal } from "surrealdb";
import * as XLSX from "xlsx";
import { CHAT_WRITE_FENCE_ERRORS, type RowPatchProposal } from "@surreal-ck/shared";
import { loadTemplateScripts, WORKSPACE_TEMPLATE_VERSION } from "@surreal-ck/shared/workspace-template";
import {
  allowBankruptcyClaimsFixtureSize,
  installBankruptcyClaimsTemplate,
} from "./bankruptcy-claims-template-pack.fixture";
import { parseCsvImport } from "./csv-import";
import { createDataCheckService } from "./data-check-runtime";
import { createEditorStore } from "./editor-store";
import { createImportBatchService, importFingerprint } from "./import-batch";
import { openImportBatchFixtureTable } from "./import-batch.fixture";
import { recordIdString, toRecordId } from "./record-id";
import { createBrowserConn } from "./surreal";
import { createTemplateSheetImportController, mapCsvHeadersToTemplateFields } from "./template-sheet-import";
import { createWorkbookTemplatesStore, templateSheetsForCreate } from "./workbook-templates";
import { createWorkbooksStore } from "./workbooks";
import { parseXlsxImport, type ParsedXlsxSheet } from "./xlsx-import";
import { createXlsxImportController } from "./xlsx-import-controller";
import { importXlsxSheetIntoTemplate, suggestXlsxSheetTarget } from "./xlsx-template-import";

const enabled = process.env.RUN_LOCAL_SURREALDB_CLAIMS_CHAIN_TESTS === "1";
const namespace = "claims_fixture";
const database = "ws_claims_e2e";
const adminSubject = "claims-fixture-admin";
const reviewerSubject = "claims-fixture-reviewer";
const firstCreditor = "回归甲公司";
const secondCreditor = "回归乙公司";
const claimHeaders = ["申报人", "申报本金", "债权类别", "申报时间", "审核状态"];

type ClaimsCheckpoint =
  | "fork-bootstrap"
  | "template-install"
  | "import-xlsx"
  | "data-check"
  | "confirm-write"
  | "import-with-rejections"
  | "retry-rejections"
  | "final-readback"
  | "sample-instantiation";

type ClaimsReport = {
  suite: "CLAIMSE2E";
  schemaVersion: 1;
  status: "passed" | "failed";
  startedAt: string;
  finishedAt: string | null;
  failedAt: ClaimsCheckpoint | null;
  versions: {
    gitCommit: string | null;
    bun: string;
    surrealdb: string | null;
    workspaceTemplate: number;
    templatePack: { name: string; sha256: string } | null;
  };
  checkpoints: Array<{
    name: ClaimsCheckpoint;
    counts: Record<string, number>;
    status: string;
    rejectedRowNumbers?: number[];
  }>;
};

function claimsWorkbook() {
  const book = XLSX.utils.book_new();
  // 文件顺序刻意与模板相反。名册必须先写，申报行才能解析债权人引用。
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    [...claimHeaders, "核定金额", "审核意见"],
    [firstCreditor, "¥1,200.50", "普通债权", "2026-10-02", "审查中", "1000", "原审查备注"],
    [secondCreditor, "2,400", "劳动债权", "2026-10-03", "待审查", "", ""],
  ]), "申报");
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ["企业名称", "主体类型", "统一社会信用代码"],
    [firstCreditor, "统一社会信用代码", "CLAIMS-E2E-A"],
    [secondCreditor, "统一社会信用代码", "CLAIMS-E2E-B"],
  ]), "名册");
  const bytes: ArrayBuffer = XLSX.write(book, { bookType: "xlsx", type: "array" });
  return parseXlsxImport(bytes, "债权整链离线夹具.xlsx");
}

async function waitForFork(url: URL, fork: ReturnType<typeof Bun.spawn>) {
  const signal = AbortSignal.timeout(7_000);
  while (!signal.aborted && fork.exitCode === null && !fork.signalCode) {
    const response = await fetch(new URL("/health", url), { signal }).catch(() => undefined);
    if (response?.ok) return;
    await Bun.sleep(25);
  }
  throw new Error("公司 fork 内存进程未就绪");
}

async function runClaimsChain(report: ClaimsReport): Promise<void> {
  const binary = process.env.SURREAL_BINARY ??
    (process.env.HOME ? join(process.env.HOME, ".surrealdb", "surreal") : "surreal");
  const sandboxEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  const commit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { env: sandboxEnv });
  expect(commit.exitCode).toBe(0);
  report.versions.gitCommit = commit.stdout.toString().trim();
  expect(report.versions.gitCommit).toMatch(/^[a-f0-9]{40}$/u);
  const version = Bun.spawnSync([binary, "version"], { env: sandboxEnv });
  expect(version.exitCode).toBe(0);
  const forkVersion = version.stdout.toString().trim();
  // Linux 发布包显示短提交号，macOS 发布包也可显示完整提交号。
  expect(forkVersion).toMatch(/native-quota[.\w-]*\+sha\.[a-f0-9]{12,40}(?=\s|$)/u);
  report.versions.surrealdb = forkVersion;
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = { ...await exportJWK(publicKey), kid: "claims-chain-fixture", alg: "RS256", use: "sig" };
  const jwks = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ keys: [key] }) });
  const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const url = new URL("http://127.0.0.1:" + reservation.port);
  reservation.stop(true);
  const endpoint = "ws://" + url.host + "/rpc";
  const authentication = { username: "fixture", password: crypto.randomUUID() };
  const sessions: Surreal[] = [];
  const runtimes: Array<Awaited<ReturnType<typeof openImportBatchFixtureTable>>> = [];
  let fork: ReturnType<typeof Bun.spawn> | undefined;
  const session = async (token: string) => {
    const db = new Surreal();
    sessions.push(db);
    await db.connect(endpoint, { namespace, database, reconnect: false });
    await db.authenticate(token);
    return db;
  };
  const tokenFor = (subject: string, access: "admin" | "participant") => new SignJWT({
    ns: namespace, db: database, ac: access, email: subject + "@example.test",
    ...(access === "admin" ? { RL: ["Owner"] } : {}),
  }).setProtectedHeader({ alg: "RS256", kid: key.kid })
    .setSubject(subject).setIssuedAt().setExpirationTime("10m").sign(privateKey);
  try {
    fork = Bun.spawn([
      binary, "start", "memory", "--no-banner", "--log", "none", "--no-defaults", "--bind", url.host,
      "--user", authentication.username, "--pass", authentication.password,
      "--allow-net", jwks.url.host,
    ], { env: sandboxEnv, stdout: "ignore", stderr: "ignore" });
    await waitForFork(url, fork);
    const root = new Surreal();
    sessions.push(root);
    await root.connect(endpoint, { authentication, reconnect: false });
    await root.query(`DEFINE NAMESPACE ${namespace}; USE NS ${namespace}; DEFINE DATABASE ${database};`).collect();
    await root.use({ namespace, database });
    const migrations = await loadTemplateScripts({ oidcJwksUrl: new URL("/jwks", jwks.url).href });
    expect(migrations.at(-1)?.version).toBe(WORKSPACE_TEMPLATE_VERSION);
    for (const migration of migrations) {
      await root.query(migration.sql).collect().catch(error => { throw new Error(migration.name, { cause: error }); });
    }
    await allowBankruptcyClaimsFixtureSize(root);
    report.checkpoints.push({ name: "fork-bootstrap", status: "ready", counts: { migrations: migrations.length } });

    report.failedAt = "template-install";
    const pack = await installBankruptcyClaimsTemplate(root);
    expect(pack.name).toBe("bankruptcy-claims");
    report.versions.templatePack = { name: pack.name, sha256: Bun.CryptoHasher.hash("sha256", pack.sql, "hex") };
    await root.close();

    const admin = createBrowserConn(await session(await tokenFor(adminSubject, "admin")));
    const reviewerToken = await tokenFor(reviewerSubject, "participant");
    const reviewerDb = await session(reviewerToken);
    const reviewer = createBrowserConn(reviewerDb);
    const templates = createWorkbookTemplatesStore({ getConn: () => admin });
    await templates.load();
    const template = templates.byKey("bankruptcy-claims");
    ok(template, "工作区未发现已安装的债权模板");
    await templates.saveCheckRules(template.id, { version: "claimse2e-v1", rules: [{
      key: "matching_amount", type: "consistency", sheet_key: "claims",
      left_field: "declared_amount", right_field: "reviewed_amount", explanation: "检查夹具的申报与审定金额是否一致",
    }] });
    const workbooks = createWorkbooksStore({ getConn: () => admin });
    const workbook = await workbooks.createFromTemplate({ ...template, sheets: templateSheetsForCreate(template) },
      undefined, { includeSampleData: false });
    ok(workbook, workbooks.error ?? "债权模板建簿失败");
    const editor = createEditorStore({ getConn: () => reviewer });
    try {
      await editor.loadWorkbook(workbook.id);
      expect(editor.sheets.map(sheet => sheet.label)).toEqual(["债权人", "债权申报"]);
      const [rosterSheet, claimSheet] = editor.sheets;
      ok(rosterSheet && claimSheet, "债权模板缺少目标数据表");
      const roster = await openImportBatchFixtureTable(reviewer, workbook.id, rosterSheet.id);
      runtimes.push(roster);
      const claims = await openImportBatchFixtureTable(reviewer, workbook.id, claimSheet.id);
      runtimes.push(claims);
      const adminActor = String((await admin.query("RETURN [fn::current_user()]"))[0]);
      const reviewerActor = String((await reviewer.query("RETURN [fn::current_user()]"))[0]);
      expect(adminActor).toMatch(/^user:/u);
      expect(reviewerActor).toMatch(/^user:/u);
      expect(adminActor).not.toBe(reviewerActor);
      const readAudits = async (verb: string) =>
        (await reviewer.query<{ actor: unknown; target: unknown }>(
          "SELECT actor, target FROM activity_event WHERE verb = $verb", { verb },
        )).map(event => ({ actor: recordIdString(event.actor), target: recordIdString(event.target) }));
      const readClassifiedWrites = async (created: number, updated: number) => {
        const creations = await readAudits("record.create");
        const updates = await readAudits("record.update");
        expect(creations).toHaveLength(created);
        expect(updates).toHaveLength(updated);
        expect(await readAudits("record.write")).toHaveLength(0);
        return [...creations, ...updates];
      };
      const [persistedWorkbookId] = await reviewer.query<unknown>(
        "SELECT VALUE id FROM $workbook", { workbook: toRecordId(workbook.id) },
      );
      ok(persistedWorkbookId);
      const workbookAudits = await readAudits("workbook.create");
      const sheetAudits = await readAudits("sheet.create");
      const dashboardAudits = await readAudits("dashboard.create");
      expect(workbookAudits).toEqual([{ actor: adminActor, target: recordIdString(persistedWorkbookId) }]);
      expect(sheetAudits).toEqual(expect.arrayContaining([
        { actor: adminActor, target: rosterSheet.id }, { actor: adminActor, target: claimSheet.id },
      ]));
      expect(sheetAudits).toHaveLength(2);
      expect(dashboardAudits).toEqual([expect.objectContaining({ actor: adminActor })]);
      expect(await readClassifiedWrites(0, 0)).toHaveLength(0);
      const initialRoster = await roster.scanAllRecords();
      const initialClaims = await claims.scanAllRecords();
      expect(initialRoster.scannedCount).toBe(0);
      expect(initialClaims.scannedCount).toBe(0);
      report.checkpoints.push({
        name: "template-install", status: "created", counts: {
          workbookAudits: workbookAudits.length, sheetAudits: sheetAudits.length, dashboardAudits: dashboardAudits.length,
          rosterRows: initialRoster.scannedCount, claimsRows: initialClaims.scannedCount,
        },
      });

      report.failedAt = "import-xlsx";
      const targetsFor = (columns: typeof claims.snapshot.columns, sheetKey: string) => {
        const definition = template.sheets.find(sheet => sheet.key === sheetKey);
        ok(definition, "模板中缺少 " + sheetKey);
        return columns.map(column => ({
          column, aliases: definition.columnDefs.find(field => field.key === column.key)?.aliases,
        }));
      };
      const destinations = [
        { id: rosterSheet.id, runtime: roster, targets: targetsFor(roster.snapshot.columns, "creditors") },
        { id: claimSheet.id, runtime: claims, targets: targetsFor(claims.snapshot.columns, "claims") },
      ];
      const destinationFor = (targetSheetId: string) => {
        const destination = destinations.find(item => item.id === targetSheetId);
        ok(destination, "未匹配导入目标数据表");
        return destination;
      };
      const batches = createImportBatchService(reviewer);
      const parsed = claimsWorkbook();
      const mappingsFor = (sheet: ParsedXlsxSheet, targetSheetId: string) =>
        mapCsvHeadersToTemplateFields(sheet.fields.map(field => field.label), destinationFor(targetSheetId).targets);
      const xlsx = createXlsxImportController({
        parsed,
        batchService: batches,
        existingTargetOrder: [rosterSheet.id, claimSheet.id],
        resolveMappings: mappingsFor,
        importNewWorkbook: async () => { throw new Error("夹具应导入已有模板表"); },
        importExistingSheet: ({ sheet, targetSheetId, batch }) => {
          const { runtime, targets } = destinationFor(targetSheetId);
          return importXlsxSheetIntoTemplate({
            sheet, targets, mappings: mappingsFor(sheet, targetSheetId),
            importRows: input => runtime.importCsvRows({ ...input, batch }),
          });
        },
      });
      expect(parsed.sheets.map(sheet => sheet.name)).toEqual(["申报", "名册"]);
      for (const sheet of parsed.sheets) {
        const targetSheetId = suggestXlsxSheetTarget(sheet, destinations);
        expect(targetSheetId).toBe(sheet.name === "申报" ? claimSheet.id : rosterSheet.id);
        ok(targetSheetId);
        xlsx.setAction(sheet.name, { kind: "map-existing", targetSheetId });
      }
      await xlsx.confirm();
      expect(xlsx.snapshot).toMatchObject({
        batchStatus: "completed", batchError: null,
        summary: { importedCount: 4, skippedCount: 0, successfulSheetCount: 2 },
      });
      ok(xlsx.snapshot.batchId, "缺少 XLSX 导入批次");
      const imported = await batches.load(xlsx.snapshot.batchId);
      ok(imported);
      expect(imported.status).toBe("completed");
      expect(imported.sheets.map(sheet => [sheet.sheetName, sheet.status, sheet.importedCount, sheet.rejectedCount]).sort())
        .toEqual([["名册", "completed", 2, 0], ["申报", "completed", 2, 0]]);
      const rosterScan = await roster.scanAllRecords();
      const claimsScan = await claims.scanAllRecords();
      expect(rosterScan.scannedCount).toBe(2);
      expect(claimsScan.scannedCount).toBe(2);
      const importedIds = [...rosterScan.records, ...claimsScan.records].map(row => row.id).sort();
      expect(imported.rows.map(row => row.status)).toEqual(Array(4).fill("success"));
      expect(imported.rows.map(row => row.targetRecordId).sort()).toEqual(importedIds);
      const importAudits = await readClassifiedWrites(4, 0);
      expect(importAudits.map(event => event.target).sort()).toEqual(importedIds);
      expect(importAudits.every(event => event.actor === reviewerActor)).toBe(true);
      const firstRosterRow = rosterScan.records.find(row => row.values.creditor_name === firstCreditor);
      const secondRosterRow = rosterScan.records.find(row => row.values.creditor_name === secondCreditor);
      ok(firstRosterRow && secondRosterRow);
      const firstClaim = claimsScan.records.find(row => Number(row.values.declared_amount) === 1200.5);
      const secondClaim = claimsScan.records.find(row => Number(row.values.declared_amount) === 2400);
      ok(firstClaim && secondClaim, "申报金额未按模板规则导入");
      expect(firstClaim.values).toMatchObject({
        creditor: firstRosterRow.id, review_status: "审查中", review_opinion: "原审查备注",
      });
      expect(Number(firstClaim.values.reviewed_amount)).toBe(1000);
      expect(String(firstClaim.values.declared_date)).toContain("2026-10-02");
      expect(secondClaim.values).toMatchObject({ creditor: secondRosterRow.id, review_status: "待审查" });
      report.checkpoints.push({
        name: "import-xlsx", status: imported.status, counts: {
          rosterRows: rosterScan.scannedCount, claimsRows: claimsScan.scannedCount,
          successfulReceipts: imported.rows.length, recordWriteAudits: importAudits.length,
        },
      });

      report.failedAt = "data-check";
      const checks = createDataCheckService(reviewer);
      const checked = await checks.start({ workbookId: workbook.id });
      expect(checked).toMatchObject({
        status: "completed", scannedCount: 4, totalCount: 4, findingCount: 1, stale: false,
      });
      expect(checked.sheetBreakdown.map(sheet => [sheet.sheetLabel, sheet.scannedCount, sheet.findingCount]).sort())
        .toEqual([["债权人", 2, 0], ["债权申报", 2, 1]]);
      expect(checked.findings).toEqual([expect.objectContaining({
        status: "pending", category: "consistency", ruleKey: "matching_amount",
        sheetId: claimSheet.id, recordId: firstClaim.id,
      })]);
      expect(await checks.load(checked.id)).toMatchObject({
        status: "completed", scannedCount: 4, findingCount: 1, findings: checked.findings,
      });
      const checkOwners = await reviewer.query<{ created_by: unknown }>(
        "SELECT created_by FROM $run", { run: toRecordId(checked.id) },
      );
      expect(checkOwners.map(row => String(row.created_by))).toEqual([reviewerActor]);
      expect(await readClassifiedWrites(4, 0)).toHaveLength(4);
      report.checkpoints.push({
        name: "data-check", status: checked.status,
        counts: { scannedRows: checked.scannedCount, findings: checked.findingCount },
      });

      report.failedAt = "confirm-write";
      // 在已生成提案的边界注入夹具，确认请求仍使用真实路由、会话和事务。
      Object.assign(process.env, {
        NODE_ENV: "test", SURREAL_URL: endpoint, SURREAL_NS: namespace,
        SURREAL_ROOT_USER: authentication.username, SURREAL_ROOT_PASS: authentication.password,
        OIDC_ISSUER: jwks.url.origin, OIDC_JWKS_URL: new URL("/jwks", jwks.url).href,
        OIDC_AUDIENCE: "claims-chain-fixture", IDP_HOOK_SECRET: "claims-chain-fixture-hook",
      });
      const { createAiChatRoutes, createRunRegistry, handleError, registerSuspendFence } =
        await import("@surreal-ck/server/acceptance-harness");
      const modelUnavailable = async () => { throw new Error("离线夹具禁止调用模型"); };
      const app = createAiChatRoutes({
        createCallerSession: session,
        registry: createRunRegistry(),
        rolloutGates: async () => "enabled",
        service: { startChat: modelUnavailable, resumeChat: modelUnavailable },
        requireUser: () => async (context, next) => {
          context.set("user", {
            subject: reviewerSubject, email: reviewerSubject + "@example.test",
            raw: { db: database, ac: "participant" }, rawToken: reviewerToken,
          });
          await next();
        },
      }).onError(handleError);
      const runId = "claimse2e-review";
      const suspendKey = "execute-one#0";
      const values = { reviewed_amount: 1200.5, review_status: "已审定" };
      const intent: RowPatchProposal = {
        type: "row-patch-proposal", sheetId: claimSheet.id, recordId: firstClaim.id,
        proposals: [
          ...Object.entries(values).map(([field, suggestedValue]) => ({
            field, suggestedValue, currentValue: firstClaim.values[field],
            basis: "离线体检发现", confidence: "high" as const,
          })),
          { field: "review_opinion", currentValue: firstClaim.values.review_opinion, suggestedValue: "未采纳的提案备注",
            basis: "离线夹具", confidence: "low" },
        ],
      };
      await reviewer.createRecord("workflow_run", {
        run_id: runId, workflow_name: "routerWorkflow", kind: "router", status: "suspended", state: {},
      });
      await registerSuspendFence(reviewerDb, { runId, suspendKey, kind: "await-write-confirm", payload: intent });
      const readFence = () => reviewer.query<{ status: string; consumed_by?: string }>(
        "SELECT status, consumed_by FROM chat_write_fence WHERE run_id = $runId AND suspend_path = $suspendKey",
        { runId, suspendKey },
      );
      const adoptionCount = async () => (await reviewer.query(
        'SELECT id FROM funnel_event WHERE event = "ai_proposal_adopted"',
      )).length;
      expect(await readFence()).toEqual([{ status: "pending" }]);
      expect(await adoptionCount()).toBe(0);
      expect((await claims.scanAllRecords()).records).toEqual(claimsScan.records);
      expect(await readClassifiedWrites(4, 0)).toHaveLength(4);
      const confirm = () => app.request("/api/chat/runs/" + runId + "/proposal-write", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ suspendKey, intent, values }),
      });
      const response = await confirm();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ written: values, created: false });
      const confirmedScan = await claims.scanAllRecords();
      expect(confirmedScan.scannedCount).toBe(2);
      const confirmed = confirmedScan.records.find(row => row.id === firstClaim.id);
      ok(confirmed);
      expect(confirmed.values).toEqual({ ...firstClaim.values, ...values });
      expect(confirmedScan.records.find(row => row.id === secondClaim.id)).toEqual(secondClaim);
      const fence = await readFence();
      expect(fence).toEqual([{ status: "consumed", consumed_by: "write-confirmed" }]);
      const replay = await confirm();
      expect(replay.status).toBe(409);
      expect(await replay.json()).toMatchObject({ error: { code: CHAT_WRITE_FENCE_ERRORS.consumed } });
      const adoptions = await adoptionCount();
      expect(adoptions).toBe(1);
      const confirmationAudits = await readClassifiedWrites(4, 1);
      expect(confirmationAudits).toHaveLength(5);
      expect(await readAudits("record.update")).toEqual([{ target: firstClaim.id, actor: reviewerActor }]);
      expect(confirmationAudits.filter(event => event.target === firstClaim.id))
        .toEqual(Array(2).fill({ target: firstClaim.id, actor: reviewerActor }));
      report.checkpoints.push({
        name: "confirm-write", status: fence[0]!.status, counts: {
          writtenFields: Object.keys(values).length, adoptionEvents: adoptions,
          recordWriteAudits: confirmationAudits.length, replayHttpStatus: replay.status,
        },
      });

      report.failedAt = "import-with-rejections";
      const csv = parseCsvImport([
        claimHeaders,
        [secondCreditor, "300", "普通债权", "2026-10-04", "待审查"],
        ["名册里没有的债权人", "450", "普通债权", "2026-10-05", "待审查"],
        [firstCreditor, "金额有误", "普通债权", "2026-10-06", "待审查"],
      ].map(row => row.join(",")).join("\n"), "债权失败夹具.csv");
      const claimTargets = destinationFor(claimSheet.id).targets;
      const csvMappings = mapCsvHeadersToTemplateFields(csv.fields.map(field => field.label), claimTargets);
      const { id: batchId } = await batches.start({
        fileName: csv.fileName, fileDigest: importFingerprint({ fields: csv.fields, rows: csv.rows }),
        mappingVersion: importFingerprint(csvMappings), mode: "existing_tables", workbookId: workbook.id,
        sheets: [{ sheetName: claimSheet.label, targetSheetId: claimSheet.id, mappings: csvMappings }],
      });
      const batch = { id: batchId, sheetName: claimSheet.label };
      const csvImport = createTemplateSheetImportController({
        parsed: csv,
        targets: claimTargets,
        importRows: async input => {
          const result = await claims.importCsvRows({ ...input, batch });
          await batches.finishCsvAttempt(batch.id, batch.sheetName, claimSheet.id, result);
          return result;
        },
      });
      await csvImport.importAll();
      expect(csvImport.snapshot).toMatchObject({ importedCount: 1, error: null });
      expect(csvImport.snapshot.rejected.map(row => [row.rowNumber, row.field]))
        .toEqual([[3, "债权人"], [4, "申报金额"]]);
      const partial = await batches.load(batch.id);
      ok(partial);
      expect(partial).toMatchObject({
        status: "partial_failure",
        sheets: [{ targetSheetId: claimSheet.id, status: "completed", importedCount: 1, rejectedCount: 2 }],
      });
      expect(partial.rows).toEqual([
        expect.objectContaining({ rowNumber: 2, status: "success", targetRecordId: expect.any(String) }),
        expect.objectContaining({ rowNumber: 3, status: "rejected", field: "债权人", targetRecordId: null }),
        expect.objectContaining({ rowNumber: 4, status: "rejected", field: "申报金额", targetRecordId: null }),
      ]);
      expect(partial.rows.slice(1).every(row => row.reason && row.sourceCells.length === claimHeaders.length)).toBe(true);
      const partialScan = await claims.scanAllRecords();
      const partialAudits = await readClassifiedWrites(5, 1);
      expect(partialScan.scannedCount).toBe(3);
      expect(partialAudits).toHaveLength(6);
      report.checkpoints.push({
        name: "import-with-rejections", status: partial.status, counts: {
          successfulReceipts: partial.rows.filter(row => row.status === "success").length,
          claimsRows: partialScan.scannedCount, recordWriteAudits: partialAudits.length,
        },
        rejectedRowNumbers: partial.rows.filter(row => row.status === "rejected").map(row => row.rowNumber),
      });

      report.failedAt = "retry-rejections";
      csvImport.updateRejectedCell(3, 0, secondCreditor);
      csvImport.updateRejectedCell(4, 1, "500");
      await csvImport.retryRejected();
      expect(csvImport.snapshot).toMatchObject({ importedCount: 3, rejected: [], error: null });
      const retried = await batches.load(batch.id);
      ok(retried);
      expect(retried).toMatchObject({
        id: partial.id, status: "completed",
        sheets: [{ targetSheetId: claimSheet.id, status: "completed", importedCount: 3, rejectedCount: 0 }],
      });
      expect(retried.rows.map(row => [row.rowNumber, row.status])).toEqual([[2, "success"], [3, "success"], [4, "success"]]);
      expect(retried.rows[0]).toEqual(partial.rows[0]);
      const [firstCsvRow] = csv.rows;
      ok(firstCsvRow);
      const importReplay = await claims.importCsvRows({
        rows: [firstCsvRow], rowNumbers: [2], mappings: csvMappings, batch,
      });
      expect(importReplay).toEqual({ importedCount: 1, rejected: [], replayedCount: 1, outcomeUnknownCount: 0 });
      expect((await batches.load(batch.id))?.rows).toEqual(retried.rows);
      const retryAudits = await readClassifiedWrites(7, 1);
      expect(retryAudits).toHaveLength(8);
      report.checkpoints.push({
        name: "retry-rejections", status: retried.status, counts: {
          successfulReceipts: retried.rows.length, replayedRows: importReplay.replayedCount ?? 0,
          recordWriteAudits: retryAudits.length,
        },
      });

      report.failedAt = "final-readback";
      // 使用新会话重新打开数据表与批次，排除导入控制器的内存状态。
      const readback = createBrowserConn(await session(reviewerToken));
      const finalRoster = await openImportBatchFixtureTable(readback, workbook.id, rosterSheet.id);
      runtimes.push(finalRoster);
      const finalClaims = await openImportBatchFixtureTable(readback, workbook.id, claimSheet.id);
      runtimes.push(finalClaims);
      const finalRosterScan = await finalRoster.scanAllRecords();
      expect(finalRosterScan.records).toEqual(rosterScan.records);
      const finalClaimsScan = await finalClaims.scanAllRecords();
      expect(finalClaimsScan).toMatchObject({ scannedCount: 5, stale: false });
      const byAmount = new Map(finalClaimsScan.records.map(row => [Number(row.values.declared_amount), row]));
      expect([...byAmount.keys()].sort((a, b) => a - b)).toEqual([300, 450, 500, 1200.5, 2400]);
      expect(byAmount.get(1200.5)).toEqual(confirmed);
      expect(byAmount.get(2400)).toEqual(secondClaim);
      for (const [index, amount, creditor] of [
        [0, 300, secondRosterRow.id], [1, 450, secondRosterRow.id], [2, 500, firstRosterRow.id],
      ] as const) {
        expect(byAmount.get(amount)).toMatchObject({
          id: retried.rows[index]?.targetRecordId,
          values: { creditor, review_status: "待审查", claim_nature: "普通债权" },
        });
      }
      expect(await createImportBatchService(readback).load(batch.id)).toEqual(retried);
      const finalChecks = createDataCheckService(readback);
      const clean = await finalChecks.start({ workbookId: workbook.id });
      expect(clean).toMatchObject({ status: "completed", scannedCount: 7, totalCount: 7, findingCount: 0, stale: false });
      expect(await finalChecks.load(clean.id)).toMatchObject({ status: "completed", scannedCount: 7, findings: [] });
      expect(await finalChecks.load(checked.id)).toMatchObject({ status: "completed", findings: checked.findings });
      const finalAudits = await readClassifiedWrites(7, 1);
      expect(finalAudits.map(event => event.target).sort()).toEqual(
        [...finalRosterScan.records, ...finalClaimsScan.records].map(row => row.id).concat(firstClaim.id).sort(),
      );
      expect(finalAudits.every(event => event.actor === reviewerActor)).toBe(true);
      report.checkpoints.push({
        name: "final-readback", status: clean.status, counts: {
          rosterRows: finalRosterScan.scannedCount, claimsRows: finalClaimsScan.scannedCount,
          scannedRows: clean.scannedCount, findings: clean.findingCount, recordWriteAudits: finalAudits.length,
        },
      });

      report.failedAt = "sample-instantiation";
      // 样例开关另一侧：默认建簿必须带样例数据。模板样例的 datetime 经 JSON 序列化边界
      // 退化为 ISO 字符串（CV-06 收口时的生产阻断形态）后，仍须按列 field_type 还原落库。
      const degradedSampleSheets = JSON.parse(
        JSON.stringify(templateSheetsForCreate(template)),
      ) as ReturnType<typeof templateSheetsForCreate>;
      const sampledWorkbook = await workbooks.createFromTemplate(
        { ...template, sheets: degradedSampleSheets },
        undefined,
      );
      ok(sampledWorkbook, workbooks.error ?? "带样例数据建簿失败");
      const sampleSheets = await reviewer.query<{ label: string; table_name: string }>(
        "SELECT label, table_name FROM sheet WHERE workbook = $workbook ORDER BY label",
        { workbook: toRecordId(sampledWorkbook.id) },
      );
      const sampleRoster = sampleSheets.find(sheet => sheet.label === "债权人");
      const sampleClaims = sampleSheets.find(sheet => sheet.label === "债权申报");
      ok(sampleRoster && sampleClaims, "带样例工作簿缺少模板数据表");
      const sampleRosterRows = await reviewer.query<{ id: unknown }>(`SELECT id FROM ${sampleRoster.table_name}`);
      const sampleClaimRows = await reviewer.query<{ declared_date: unknown; creditor: unknown; t: string }>(
        `SELECT declared_date, creditor, type::of(declared_date) AS t FROM ${sampleClaims.table_name}`,
      );
      expect(sampleRosterRows).toHaveLength(6);
      expect(sampleClaimRows).toHaveLength(12);
      // 全部样例申报的日期落库为 datetime 类型，引用解析到本实例的债权人记录。
      expect(sampleClaimRows.every(row => row.t === "datetime")).toBe(true);
      const sampleRosterIds = new Set(sampleRosterRows.map(row => recordIdString(row.id)));
      expect(sampleClaimRows.every(row => sampleRosterIds.has(recordIdString(row.creditor)))).toBe(true);
      expect(sampleClaimRows.some(row => String(row.declared_date).includes("2026-06-02"))).toBe(true);
      report.checkpoints.push({
        name: "sample-instantiation", status: "created", counts: {
          rosterRows: sampleRosterRows.length, claimsRows: sampleClaimRows.length,
          datetimeTypedRows: sampleClaimRows.filter(row => row.t === "datetime").length,
        },
      });
    } finally {
      editor.reset();
    }
  } finally {
    if (fork && fork.exitCode === null && !fork.signalCode) fork.kill("SIGKILL");
    await fork?.exited;
    await Promise.allSettled(runtimes.map(runtime => runtime.close()));
    await Promise.allSettled(sessions.map(db => db.close()));
    jwks.stop(true);
  }
}

test.skipIf(!enabled)("P-06 CLAIMSE2E · 公司 fork 内存库中的债权整链", async () => {
  const report: ClaimsReport = {
    suite: "CLAIMSE2E",
    schemaVersion: 1,
    status: "failed",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    failedAt: "fork-bootstrap",
    versions: {
      gitCommit: null, bun: Bun.version, surrealdb: null, workspaceTemplate: WORKSPACE_TEMPLATE_VERSION, templatePack: null,
    },
    checkpoints: [],
  };
  try {
    await runClaimsChain(report);
    report.status = "passed";
    report.failedAt = null;
  } finally {
    report.finishedAt = new Date().toISOString();
    const output = process.env.CLAIMSE2E_RESULT ?? join(tmpdir(), "CLAIMSE2E.json");
    // 制品只含版本、时间、状态与计数。详细断言留在测试日志。
    await Bun.write(output, JSON.stringify(report, null, 2) + "\n");
  }
}, 60_000);
