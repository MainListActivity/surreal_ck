import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildClaimsAttachmentKey } from "../claims-portal/storage";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { BUSINESS_TABLES, BusinessArchiveChanged, businessArchiveChangedTrailer, exportBusiness } from "./business-export";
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

test("only observed snapshot drift produces the explicit failure trailer, not a success archive", async () => {
  const { data, source } = fixture();
  source.download = async () => { data.sheet.pop(); return original; };
  await expect(collect(source)).rejects.toBeInstanceOf(BusinessArchiveChanged);

  const unavailable = fixture().source;
  unavailable.download = async () => { throw new Error("synthetic storage interruption"); };
  await expect(collect(unavailable)).rejects.not.toBeInstanceOf(BusinessArchiveChanged);

  const failed = Buffer.from(businessArchiveChangedTrailer());
  expect(failed.byteLength).toBe(2048);
  expect(failed.subarray(0, 15).toString()).toBe("EXPORT_CHANGED\0");
  expect(failed.subarray(512, 541).toString()).toBe("workspace-business-changed-v1");
  expect(failed.subarray(541).every(byte => byte === 0)).toBe(true);
  expect(failed.includes("EXPORT_OK")).toBe(false);
  expect(failed.includes("manifest.json")).toBe(false);
});

test("negotiated gzip preserves TAR completion and drift markers while old clients fail closed", async () => {
  for (const [allowChange, encoding, compressed, drift] of [
    [false, "gzip", false, true],
    [true, "", false, true],
    [true, "gzip;q=0.000, br", false, false],
    [true, "br, GZip; q=0.5", true, true],
    [true, "gzip, deflate, br", true, false],
  ] as const) {
    let sheetReads = 0;
    const routes = createClaimsPortalRoutes({
      service: new ClaimsPortalService({ resolveWorkspace: async () => ({ dbName: "ws_demo" }) }),
      requireUser: () => async (c, next) => {
        c.set("user", { subject: "demo", rawToken: "demo", raw: { ac: "admin", db: "ws_demo", ns: "main" } });
        await next();
      },
      workspaceScope: { hasCurrentAdminScope: async () => true },
      openCallerSession: async () => ({
        query: (sql: string, vars: Record<string, unknown>) => ({
          collect: async () => sql.startsWith("RETURN") ? [["ws_demo", "admin"]]
            : drift && vars.tableName === "sheet" && ++sheetReads === 2 ? [[{ id: "sheet:demo", table_name: "ent_demo" }]] : [[]],
        }),
        close: async () => {},
      }) as never,
    }).onError(handleError);
    const res = await routes.request("/api/workspaces/demo/business-export",
      { headers: { "accept-encoding": encoding, ...(allowChange ? { "x-workspace-export-format": "2" } : {}) } });
    expect(res.headers.get("content-encoding")).toBe(compressed ? "gzip" : null);
    expect(res.headers.get("vary")).toContain("Accept-Encoding");
    expect(res.status).toBe(200);
    if (!allowChange) await expect(res.arrayBuffer()).rejects.toThrow("workspace-export-incomplete");
    else {
      const wire = Buffer.from(await res.arrayBuffer());
      const bytes = compressed ? Buffer.from(Bun.gunzipSync(wire)) : wire;
      if (compressed) expect(wire.length).toBeLessThan(bytes.length);
      if (!drift) {
        expect(bytes.includes("EXPORT_OK")).toBe(true);
        expect(bytes.includes("manifest.json")).toBe(true);
        expect(bytes.length % 512).toBe(0);
        continue;
      }
      expect(bytes.subarray(-2048)).toEqual(Buffer.from(businessArchiveChangedTrailer()));
      expect(bytes.includes("EXPORT_OK")).toBe(false);
      expect(bytes.includes("manifest.json")).toBe(false);
    }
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

test("real tar extraction preserves original attachment names, bytes and references across pages", async () => {
  const { data, source } = fixture();
  const names = ["凭证.pdf", "凭证.pdf", "非常长".repeat(60) + ".XLSX", "说明",
    "../folder/../证据.png", "CON.pdf", "..\\目录\\..隐藏:材料?*.jpg",
    "a\u0001<bad>|\u202e.txt", "lpt¹.csv", "invoice.exe", ...Array<string>(92).fill("凭证.pdf")];
  data.claim_attachment = names.map((fileName, i) => {
    const id = "claim_attachment:u_" + String(i).padStart(3, "0");
    const storage_key = buildClaimsAttachmentKey({ workspaceDb: source.db, submissionId: record.submission_id,
      attachmentId: id, fileName });
    return { ...record, id, storage_key, file_name: fileName };
  });
  data.claim_upload_intent = data.claim_attachment.map((a, i) => ({
    ...data.claim_upload_intent[0], id: "claim_upload_intent:" + i, attachment_id: a.id, storage_key: a.storage_key,
  }));
  const dir = mkdtempSync(join(tmpdir(), "business-export-"));
  try {
    const tar = Bun.spawnSync(["tar", "-xf", "-", "-C", dir], { stdin: await collect(source) });
    expect(tar.exitCode).toBe(0);
    const read = (path: string) => readFileSync(join(dir, path));
    const files: { path: string; attachment?: string; sha256: string }[] =
      JSON.parse(read("manifest.json").toString()).files;
    const rows: { id: string; file_name: string; archive_path: string; submission_id: string }[] =
      [0, 1].flatMap(page => JSON.parse(read("tables/claim_attachment/" + page + ".json").toString()));
    expect(readdirSync(join(dir, "attachments"))).toHaveLength(names.length);
    expect(rows.map(r => r.file_name)).toEqual(names);
    for (const [i, row] of rows.entries()) {
      const file = files.find(f => f.attachment === row.id)!;
      expect(row.archive_path).toBe(file.path);
      expect(row.submission_id).toBe(record.submission_id);
      expect(file.path.startsWith("attachments/" + String(i + 1).padStart(3, "0") + "-")).toBe(true);
      expect(Buffer.byteLength(file.path)).toBeLessThanOrEqual(99);
      expect(file.path.slice(12)).not.toMatch(/[\\/:*?"<>|\p{C}]|\.\./u);
      expect(read(file.path)).toEqual(original);
      expect(sha(read(file.path))).toBe(file.sha256);
    }
    expect(rows[0].archive_path).toBe("attachments/001-凭证.pdf");
    expect(rows[1].archive_path).toBe("attachments/002-凭证.pdf");
    expect(rows[2].archive_path).toMatch(/-[非常长]+\.XLSX$/u);
    expect(rows[3].archive_path).toEndWith("-说明");
    expect(rows[4].archive_path).toEndWith("-证据.png");
    expect(rows[5].archive_path).toEndWith("-attachment.pdf");
    expect(rows[6].archive_path).toEndWith("-隐藏_材料.jpg");
    expect(rows[8].archive_path).toEndWith("-attachment.csv");
    expect(rows[9].archive_path).toEndWith(".bin");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paper receipt provenance and audit link to the exported submission without internal upload state", async () => {
  const { data, source } = fixture();
  const paper = { id: record.submission_id, paper_actor: "manager", paper_name: "经办人", paper_received: "2026-12-19",
    paper_source: "邮寄", paper_zone: "Asia/Shanghai", paper_review: true };
  const audit = { id: "claim_paper_audit:test", action: "uploaded", actor: "manager",
    submission_id: paper.id, attachment_id: record.id };
  data.claim_submission = [{ ...paper, paper_upload: "internal" }];
  data.claim_paper_audit = [audit];
  const addition = {id:"claim_paper_addition:test",submission_id:paper.id,files:[record.id],sequence_no:2,
    corrects:"claim_paper_addition:first",reason:"重新核对",note:"收据",actor:"manager",decision_version:1};
  const disposition = {id:"claim_paper_disposition:test",addition:addition.id,decision_version:1,
    outcome:"return",actor:"reviewer",reason:"内部说明",request_text:"请补充"};
  data.claim_paper_addition = [addition];
  data.claim_paper_disposition = [disposition];
  const stdin = await collect(source);
  for (const [name, row] of [["claim_submission", paper], ["claim_paper_audit", audit],
    ["claim_paper_addition", addition], ["claim_paper_disposition", disposition]] as const) {
    const file = Bun.spawnSync(["tar", "-xOf", "-", "tables/" + name + "/0.json"], { stdin });
    expect(file.exitCode).toBe(0);
    expect(JSON.parse(file.stdout.toString())).toEqual([row]);
  }
});
