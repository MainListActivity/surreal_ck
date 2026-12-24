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
    const makeRoutes = () => createClaimsPortalRoutes({
      service: new ClaimsPortalService({
        getSession: async () => session, resolveWorkspace: async () => ({ dbName: database }),
        createStorage: () => objects, getAttachmentConfig: () => ({
          endpoint: "https://example.invalid", accountId: "x", bucket: "x", accessKeyId: "x", secretAccessKey: "x",
        }),
      }),
      workspaceScope: { hasCurrentAdminScope: async () => true },
      requireUser: () => async (c, next) => { c.set("user", { subject: "demo", raw, rawToken }); await next(); },
      openCallerSession: (token, opts) => createCallerSession(token, { ...opts, surrealUrl: server.url }),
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
    await db.query(`UPSERT workspace_write_state:current SET hosted=true,writable_until=time::now()-1m;`).collect();
    raw = { ...raw, RL: ["Viewer"] };
    rawToken = await new SignJWT(raw).setProtectedHeader({ alg: "HS512" }).setSubject("demo")
      .setExpirationTime("2m").sign(new TextEncoder().encode(key));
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

  } finally { await server.close(); }
}, 60000);
