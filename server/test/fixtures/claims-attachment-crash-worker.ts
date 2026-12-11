// Separate executable: the test sends SIGKILL, not an exception through the request stack.
import { mkdir, open, readFile, rename, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Surreal } from "surrealdb";
import { uploadRegistered, reconcileUploads } from "../../src/claims-portal/attachment-intent";
import { HttpError } from "../../src/http-error";
import type { ClaimsAttachmentStorage } from "../../src/claims-portal/storage";

const [action, dir, url, scenario = "fixture", label = "single"] = Bun.argv.slice(2);
if (!dir || !url || !/^ws:\/\/127\.0\.0\.1:\d+\/rpc$/.test(url)) throw Error("local fixture required");
const database = "ws_claim_crash", client = new Surreal();
const bytes = new TextEncoder().encode("synthetic claim evidence");
const pathFor = (key: string) => join(dir, createHash("sha256").update(key).digest("hex"));
const store: ClaimsAttachmentStorage = {
  async putObject({ key, bytes }) {
    await mkdir(dir, { recursive: true });
    if (action === "http-race") {
      await writeFile(join(dir, "..", "put-" + label), "");
      let released = false;
      for (let i = 0; i < 300; i++) {
        released = await access(join(dir, "..", "both-put-go")).then(() => true, () => false);
        if (released) break;
        await Bun.sleep(25);
      }
      if (!released) throw Error("object writer was not released");
    }
    // An object PUT is atomically visible to competing GETs, as with R2.
    const temporary = pathFor(key) + "." + process.pid;
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, pathFor(key));
    const directory = await open(dir, "r");
    try { await directory.sync(); } finally { await directory.close(); }
    if (action === "die-after-put") {
      process.stdout.write("object-fsynced\n");
      await new Promise<void>(() => {});
    }
  },
  async getObject(key) {
    if (action === "read-unknown") throw new Error("synthetic object store unavailable");
    const body = await readFile(pathFor(key)).catch(async e => {
      if (e.code !== "ENOENT") throw e;
      if (action === "http-race") await writeFile(join(dir, "..", "observed-missing-" + label), "");
      throw new HttpError(404, "attachment-object-missing", "synthetic missing object");
    });
    return { body, contentLength: body.length, contentType: "application/pdf" };
  },
};
try {
  await client.connect(url, { namespace: "qa", database,
    authentication: { username: process.env.SYNTHETIC_FIXTURE_USER!, password: process.env.SYNTHETIC_FIXTURE_PASSWORD! } });
  const db = { query: (sql: string, vars?: Record<string, unknown>) => client.query(sql, vars).collect() };
  if (action.startsWith("http-")) {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 404 });
      try {
        if (action === "http-race") await writeFile(join(dir, "..", "request-" + label), "");
        const row = await uploadRegistered(db, store, database, "claim_submission:" + scenario,
          request.headers.get("Idempotency-Key") ?? undefined, { attachmentType: "contract",
            contentType: "application/pdf", fileName: "fixture.pdf", byteSize: bytes.length },
          new Uint8Array(await request.arrayBuffer()));
        if (action === "http-drop-ack") {
          // Control channel only: no bytes have been returned to the HTTP client.
          await writeFile(join(dir, "..", "committed"), String(row.id));
          await new Promise<void>(() => {});
        }
        return Response.json({ id: String(row.id) });
      } catch (e) {
        if (e instanceof Error && "code" in e && e.code === "claims-upload-incomplete") {
          return Response.json({ pending: true }, { status: 503 });
        }
        throw e;
      }
    }});
    process.stdout.write(String(server.port) + "\n");
    await new Promise<void>(() => {});
  } else if (action === "reconcile" || action === "read-unknown") await reconcileUploads(db, store);
  else if (action === "die-after-put" || action === "retry") await uploadRegistered(db, store, database,
    "claim_submission:fixture", "a".repeat(64), { attachmentType: "contract", fileName: "fixture.pdf",
      contentType: "application/pdf", byteSize: bytes.length }, bytes);
  else throw Error("unknown fixture action");
} finally { await client.close(); }
