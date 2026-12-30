import { ensureSystemSchema } from "../db/system-schema";
import { env, overrideEnv } from "../env";
import { createWorkspaceScopeModule } from "./workspace-scope";
import { handleError } from "../middleware/error";
import { test, expect } from "bun:test";
import { SignJWT } from "jose";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { createCallerSession } from "../ai/caller-session";
import { ClaimsPortalService } from "../claims-portal/service";
import { createClaimsPortalRoutes } from "../routes/claims-portal";
import { uploadRegistered } from "../claims-portal/attachment-intent";

const binary = process.env.SURREAL_BINARY;
test.skipIf(!binary)("business export: signed admin + real fork + two pages and registered attachment", async () => {
  const server = startMemorySurrealFork(binary!);
  const database = "ws_export";
  const previous = { DEPLOYMENT_MODE: env.DEPLOYMENT_MODE, EXPIRED_WORKSPACE_VIEWER: env.EXPIRED_WORKSPACE_VIEWER,
    EXPIRED_WORKSPACE_VIEWER_SLUGS: env.EXPIRED_WORKSPACE_VIEWER_SLUGS };
  try {
    await server.ready();
    const db = await server.connect({ namespace: "main", database });
    const migrations = await loadTemplateScripts({ oidcJwksUrl: "https://example.invalid/jwks" });
    for (const migration of migrations) await db.query(migration.sql).collect();
    const key = crypto.randomUUID() + crypto.randomUUID();
    await db.query(`
      DEFINE ACCESS OVERWRITE admin ON DATABASE TYPE JWT ALGORITHM HS512 KEY '${key}';
      UPDATE workspace_resource_quota:current SET plan = resource_quota_plan:max;
      CREATE workbook:demo SET name = "fixture";
      DEFINE TABLE ent_fixture SCHEMALESS;
      CREATE sheet:demo SET workbook = workbook:demo, label = "example", table_name = "ent_fixture",
        column_defs = [{key:"name"}];
      CREATE ent_fixture:precision SET amount=1234567890.123456789dec, posted=d"2025-01-02T12:34:56.123456789Z", ref=workbook:demo;
      CREATE office_message:targeted SET author=user:author, to=user:recipient, body="not-exportable";
      CREATE office_message:public_message SET author=user:author, body="exportable";
      CREATE creditor_roster:c SET name = "fixture", subject_type = "person", identity_code = "fixture";
      CREATE claim_submission:a SET roster_id = creditor_roster:c, identity_code = "fixture", status = "draft";
    `).collect();
    await db.query("INSERT INTO ent_fixture $items;", { items: Array.from({ length: 101 }, (_, n) => ({ name: String(n) })) }).collect();
    const system = await server.connect({ namespace: "main", database: "_system" });
    await ensureSystemSchema(system, { namespace: "main" });
    await system.query(`
      CREATE workspace:export_fixture SET slug='demo', db_name=$database, name='Fixture', status='active', owner_subject='demo',
        desired_entitlement=resource_entitlement:export_fixture, applied_entitlement=resource_entitlement:export_fixture,
        desired_quota_projection=quota_policy_projection:fixture, applied_quota_projection=quota_policy_projection:fixture,
        quota_migration_state='native_verified';
      CREATE workspace_quota_runtime:export_fixture SET workspace=workspace:export_fixture, sync_state='in_sync',
        service_mode='standard', quota_compliance='compliant', capacity_state='normal', ledger_state='ready',
        usage_trusted=true, last_native_audit_at=time::now();
      INSERT INTO user_workspace_index {subject:'demo',email:'export-fixture@example.test',workspace:workspace:export_fixture,db_name:$database,role:'admin'};
      INSERT INTO user_workspace_index {subject:'ordinary-member',email:'member-fixture@example.test',workspace:workspace:export_fixture,db_name:$database,role:'participant'};
      CREATE billing_account:export_fixture SET account_key='export-fixture', name='Fixture', kind='team', status='active';
      CREATE quota_subscription:export_fixture SET billing_account=billing_account:export_fixture,source='contract',status='active',revision=1,correlation_id='fixture';
      CREATE quota_subscription_item:export_fixture SET workspace=workspace:export_fixture,subscription=quota_subscription:export_fixture,
        status='active',plan_revision=quota_plan_revision:max_v4,product_plan_revision=product_plan_revision:hosted_team_v1,
        effective_from=time::now()-3d,effective_until=time::now()+1h,revision=1,correlation_id='fixture';
      CREATE resource_entitlement:export_fixture SET workspace=workspace:export_fixture,revision=1,source_type='contract',
        plan_revision=quota_plan_revision:max_v4,service_mode='standard',rules=[],source_digest='fixture',effective_at=time::now(),correlation_id='fixture';
    `, { database }).collect();
    await db.query(`
      CREATE user:export_admin SET kind='human',subject='demo',email='export-fixture@example.test',is_admin=true;
      CREATE user:export_member SET kind='human',subject='ordinary-member',email='member-fixture@example.test',is_admin=false;
    `).collect();
    overrideEnv({ DEPLOYMENT_MODE: "saas", EXPIRED_WORKSPACE_VIEWER: "on", EXPIRED_WORKSPACE_VIEWER_SLUGS: "demo" });
    const original = Buffer.from([1, 99, 2, 0]);
    const storage = new Map<string, Uint8Array>();
    const objects = {
      async putObject(input: { key: string; bytes: Uint8Array }) { storage.set(input.key, input.bytes); },
      async getObject(key: string) {
        const body = storage.get(key)!;
        return { body, contentLength: body.length, contentType: "application/octet-stream" };
      },
    };
    const session = { query: (sql: string, vars?: Record<string, unknown>) => db.query(sql, vars).collect() };
    await uploadRegistered(session, objects, database, "claim_submission:a", undefined, {
      attachmentType: "contract", fileName: "a.pdf", contentType: "application/pdf", byteSize: original.length,
    }, original);
    let raw = { ns: "main", db: database, ac: "admin", RL: ["Owner"] };
    let rawToken = await new SignJWT(raw).setProtectedHeader({ alg: "HS512" }).setSubject("demo")
      .setExpirationTime("2m").sign(new TextEncoder().encode(key));
    const caller = await createCallerSession(rawToken, { surrealUrl: server.url, logQueries: false });
    try {
      const [messages] = await caller.query("SELECT id FROM office_message;").collect();
      expect(messages).toHaveLength(2);
    } finally { await caller.close(); }
    let subject = "demo";
    let opened = 0;
    type Fault = "error" | "timeout" | "unknown";
    const makeRoutes = (fault?: Fault, remaining = 0, successfulReadsBeforeFault = 0) => createClaimsPortalRoutes({
      service: new ClaimsPortalService({
        getSession: async () => session, resolveWorkspace: async () => ({ dbName: database }),
        createStorage: () => objects, getAttachmentConfig: () => ({
          endpoint: "https://example.invalid", accountId: "x", bucket: "x", accessKeyId: "x", secretAccessKey: "x",
        }),
      }),
      workspaceScope: createWorkspaceScopeModule({ namespace: "main", getDbSession: async databaseName => {
        const source = databaseName === "_system" ? system : db;
        return {
          use: target => source.use(target),
          async query(sql, vars) {
            if (databaseName === "_system" && sql.includes('kind: "role"') && successfulReadsBeforeFault-- <= 0 && remaining-- > 0) {
              if (fault === "unknown") return [{kind:"role"}];
              if (fault === "timeout") {
                await Bun.sleep(20);
                throw new DOMException("Synthetic read deadline", "TimeoutError");
              }
              throw new Error("Synthetic temporary read failure");
            }
            return source.query(sql, vars).collect();
          },
        };
      } }),
      requireUser: () => async (c, next) => { c.set("user", { subject, raw, rawToken }); await next(); },
      openCallerSession: (token, opts) => { opened++; return createCallerSession(token, { ...opts, surrealUrl: server.url }); },
    }).onError(handleError);
    const routes = makeRoutes();
    const response = await routes.request("/api/workspaces/demo/business-export");
    expect(response.status).toBe(200);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const unpack = (name: string) => Bun.spawnSync(["tar","-xOf","-",name], { stdin: bytes }).stdout;
    const manifest = JSON.parse(unpack("manifest.json").toString());
    const attachment = manifest.files.find((f: {attachment?: string}) => f.attachment);
    expect(attachment.path).toBe("attachments/001-a.pdf");
    expect(JSON.parse(unpack("tables/claim_attachment/0.json").toString())).toMatchObject([
      { id: attachment.attachment, file_name: "a.pdf", archive_path: attachment.path },
    ]);
    expect(attachment.verifiedAtUpload).toBe(true);
    expect(unpack(attachment.path)).toEqual(original);
    expect(JSON.parse(unpack("tables/ent_fixture/1-example.json").toString())).toHaveLength(2);
    const exported = [0, 1].flatMap(n => JSON.parse(unpack(`tables/ent_fixture/${n}-example.json`).toString()));
    expect(exported.find(row => row.id === "ent_fixture:precision")).toMatchObject({
      amount: "1234567890.123456789", posted: "2025-01-02T12:34:56.123456789Z", ref: "workbook:demo",
    });
    const publicRows = JSON.parse(unpack("tables/office_message/0.json").toString());
    expect(publicRows).toHaveLength(1);
    expect(publicRows[0].body).toBe("exportable");
    expect((await routes.request("/api/workspaces/demo/business-export")).status).toBe(429);
    async function checkExportAvailability() {
      for (const fault of ["error", "timeout", "unknown"] as const) {
        const recovered = await makeRoutes(fault, 1).request("/api/workspaces/demo/business-export");
        expect(recovered.status).toBe(200);
        const recoveredBytes = new Uint8Array(await recovered.arrayBuffer());
        expect(Bun.spawnSync(["tar", "-xOf", "-", attachment.path], { stdin: recoveredBytes }).stdout).toEqual(original);
        const before = opened;
        const unavailable = await makeRoutes(fault, Infinity).request("/api/workspaces/demo/business-export");
        expect(unavailable.status).toBe(503);
        expect(opened).toBe(before);
      }
      const resumed = await makeRoutes("unknown", 1, 1).request("/api/workspaces/demo/business-export");
      expect(resumed.status).toBe(200);
      expect(Bun.spawnSync(["tar", "-xOf", "-", attachment.path], { stdin: new Uint8Array(await resumed.arrayBuffer()) }).stdout).toEqual(original);
      const interrupted = await makeRoutes("unknown", Infinity, 1).request("/api/workspaces/demo/business-export");
      expect(interrupted.status).toBe(200);
      await expect(interrupted.arrayBuffer()).rejects.toThrow("workspace-export-incomplete");
    }
    await checkExportAvailability();
    await system.query("UPDATE quota_subscription_item:export_fixture SET effective_until=time::now()-5s;").collect();
    await db.query(`UPSERT workspace_write_state:current SET hosted=true,writable_until=time::now()-1m;`).collect();
    raw = { ...raw, RL: ["Viewer"] };
    rawToken = await new SignJWT(raw).setProtectedHeader({ alg: "HS512" }).setSubject("demo")
      .setExpirationTime("2m").sign(new TextEncoder().encode(key));
    const readOnly = await createCallerSession(rawToken, { surrealUrl: server.url, logQueries: false });
    try {
      expect(await readOnly.query("SELECT VALUE table_name FROM sheet:demo;").collect()).toEqual([["ent_fixture"]]);
      expect(await readOnly.query("UPDATE sheet:demo SET label='unexpected';").collect()).toEqual([[]]);
      expect(await readOnly.query("SELECT VALUE label FROM sheet:demo;").collect()).toEqual([["example"]]);
    } finally { await readOnly.close(); }
    const viewer = await makeRoutes().request("/api/workspaces/demo/business-export");
    expect(viewer.status).toBe(200);
    const viewBytes = new Uint8Array(await viewer.arrayBuffer());
    const viewUnpack = (name: string) => Bun.spawnSync(["tar","-xOf","-",name], { stdin: viewBytes }).stdout;
    for (const file of [attachment.path, "tables/claim_attachment/0.json", "tables/ent_fixture/0-example.json",
      "tables/ent_fixture/1-example.json", "tables/office_message/0.json"]) {
      expect(viewUnpack(file)).toEqual(unpack(file));
    }
    const viewerManifest = JSON.parse(viewUnpack("manifest.json").toString());
    expect(viewerManifest.files).toEqual(manifest.files);
    await checkExportAvailability();
    subject = "ordinary-member";
    raw = { ...raw, ac: "participant", RL: ["Editor"] };
    rawToken = await new SignJWT(raw).setProtectedHeader({ alg: "HS512" }).setSubject(subject)
      .setExpirationTime("2m").sign(new TextEncoder().encode(key));
    for (const fault of ["error", "timeout", "unknown"] as const) {
      const before = opened;
      expect((await makeRoutes(fault, Infinity).request("/api/workspaces/demo/business-export")).status).toBe(403);
      expect(opened).toBe(before);
    }

  } finally { overrideEnv(previous); await server.close(); }
}, 60000);
