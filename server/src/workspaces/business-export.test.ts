import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { BUSINESS_TABLES, exportBusiness } from "./business-export";
import { createClaimsPortalRoutes } from "../routes/claims-portal";
import { ClaimsPortalService } from "../claims-portal/service";
import { handleError } from "../middleware/error";

const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const original = Buffer.from([0, 255, 1]);
const record = { id: "claim_attachment:u_1", submission_id: "claim_submission:a",
  storage_key: "claims/ws_demo/a/u_1/example.bin", file_name: "example.bin", byte_size: 3 };

function fixture() {
  const data: Record<string, Record<string, unknown>[]> = {
    sheet: ["ent_a", "ent_b", "mtg_arch_0123456789abcdef", "creditor_roster", "enterprise_ledger"]
      .map((table_name, i) => ({ id: "sheet:s" + i, table_name })),
    ent_a: Array.from({ length: 103 }, (_, n) => ({ id: "ent_a:s" + n, value: n })),
    claim_attachment: [{ ...record }],
    claim_upload_intent: [{ id: "claim_upload_intent:u_1", state: "ready", attachment_id: record.id,
      sha256: sha(original), storage_key: record.storage_key, byte_size: 3 }],
  };
  const source = {
    db: "ws_demo", check: async () => {}, download: async () => original,
    query: async (sql: string, vars: Record<string, unknown>) => {
      if (sql.startsWith("RETURN")) return [["ws_demo", "admin"]];
      const rows = data[String(vars.tableName)] ?? [];
      const index = vars.cursor ? rows.findIndex(r => r.id === vars.cursor) + 1 : 0;
      return [structuredClone(rows.slice(index, index + 100))];
    },
  };
  return { data, source };
}
async function collect(src: Parameters<typeof exportBusiness>[0]) {
  const chunks = [];
  for await (const chunk of exportBusiness(src)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test("tar includes paged worksheets, announcements, originals and verifiable manifest; no control or private tables", async () => {
  const bytes = await collect(fixture().source);
  const archive = Bun.spawnSync(["tar", "-tf", "-"], { stdin: bytes });
  expect(archive.exitCode).toBe(0);
  const names = archive.stdout.toString().trim().split("\n");
  expect(names.slice(-2)).toEqual(["manifest.json", "EXPORT_OK"]);
  expect(names).toContain("tables/ent_a/1.json");
  expect(names).toContain("tables/ent_b/0.json");
  expect(names).toContain("tables/creditor_announcement/0.json");
  expect(names).toContain("tables/mtg_arch_0123456789abcdef/0.json");
  expect(bytes.includes("claims/ws_demo/")).toBe(false);
  for (const table of ["employee_credential", "system_workbook", "creditor_announcement_reader", "claim_access_token",
    "meeting_note", "meeting_evidence_archive", "memory_thread", "user", "claim_upload_intent"]) {
    expect(BUSINESS_TABLES as readonly string[]).not.toContain(table);
  }
  const unpack = (name: string) => Bun.spawnSync(["tar", "-xOf", "-", name], { stdin: bytes }).stdout;
  const manifest = JSON.parse(unpack("manifest.json").toString());
  expect(manifest.files.length).toBe(names.length - 2);
  const attachment = manifest.files.find((f: {attachment?: string}) => f.attachment);
  expect(attachment.sha256).toBe(sha(original));
  expect(attachment.verifiedAtUpload).toBe(true);
  expect(unpack(attachment.path)).toEqual(original);
  for (const item of manifest.files) {
    const file = unpack(item.path);
    expect(sha(file)).toBe(item.sha256);
    expect(file.length).toBe(item.bytes);
  }
});
test("Chinese table labels survive ustar without collisions, path traversal or split UTF-8", async () => {
  const { data, source } = fixture();
  data.sheet[0].label = "华夏收支明细";
  data.sheet[1].label = "华夏收支明细";
  data.sheet[2].label = "../报表/\\\n\u202e" + "複雜".repeat(90);
  data.ent_a = Array.from({ length: 2051 }, (_, n) => ({ id: "ent_a:s" + n, value: n }));
  const bytes = await collect(source);
  const unpack = (path: string) => Bun.spawnSync(["tar", "-xOf", "-", path], { stdin: bytes }).stdout;
  const manifest: {files: {path: string; rows?: number; sha256: string}[]} = JSON.parse(unpack("manifest.json").toString());
  const pages = manifest.files.filter(file => file.path.startsWith("tables/ent_a/"));
  expect(pages).toHaveLength(21);
  expect(pages[20].path).toBe("tables/ent_a/20-华夏收支明细.json");
  expect(pages.reduce((n, file) => n + file.rows!, 0)).toBe(2051);
  expect(JSON.parse(unpack(pages[20].path).toString())).toHaveLength(51);
  expect(manifest.files.some(file => file.path === "tables/ent_b/0-华夏收支明细.json")).toBe(true);
  const long = manifest.files.find(file => file.path.startsWith("tables/mtg_arch_"))!;
  expect(Buffer.byteLength(long.path)).toBeLessThanOrEqual(99);
  expect(long.path).toMatch(/^tables\/mtg_arch_[a-f0-9]+\/0-报表_([複雜]+)\.json$/u);
  expect(sha(unpack(long.path))).toBe(long.sha256);
});

test("untrusted sheet, stale upload, missing object, hash or size mismatch, drift and session change fail closed", async () => {
  for (const issue of ["sheet", "pending", "missing", "hash", "size", "drift", "session", "intent", "key"]) {
    const { data, source } = fixture();
    if (issue === "sheet") data.sheet[0].table_name = "employee_credential";
    if (issue === "pending") data.claim_upload_intent[0].state = "pending";
    if (issue === "missing") source.download = async () => { throw Error(); };
    if (issue === "hash") source.download = async () => Buffer.from([1, 2, 3]);
    if (issue === "size") data.claim_attachment[0].byte_size = 999;
    if (issue === "drift") source.download = async () => { data.sheet.pop(); return original; };
    if (issue === "session") source.db = "ws_other";
    if (issue === "intent") data.claim_upload_intent = [];
    if (issue === "key") data.claim_attachment[0].storage_key = "claims/ws_other/x/y/example.bin";
    await expect(collect(source)).rejects.toThrow();
  }
});

test("reject mismatched slug, participant, wrong namespace or revoked admin before scanning", async () => {
  for (const raw of [{ ac: "admin", db: "ws_bad", ns: "main" }, { ac: "participant", db: "ws_demo", ns: "main" },
    { ac: "admin", db: "ws_demo", ns: "other" }, { ac: "admin", db: "ws_demo", ns: "main" }]) {
    let opens = 0;
    const routes = createClaimsPortalRoutes({
      service: new ClaimsPortalService({ resolveWorkspace: async () => ({ dbName: "ws_demo" }) }),
      requireUser: () => async (c, next) => { c.set("user", { subject: "demo", rawToken: "demo", raw }); await next(); },
      workspaceScope: { hasCurrentAdminScope: async () => raw.ns !== "main" || raw.db !== "ws_demo" || raw.ac !== "admin" },
      openCallerSession: async () => { opens++; throw Error(); },
    }).onError(handleError);
    expect((await routes.request("/api/workspaces/demo/business-export")).status).toBe(403);
    expect(opens).toBe(0);
  }
});
