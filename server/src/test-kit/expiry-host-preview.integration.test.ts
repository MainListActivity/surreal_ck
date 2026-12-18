import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StringRecordId, Surreal } from "surrealdb";
import { hostPreviewReadRpc } from "./expiry-host-preview";

const binary = process.env.SURREAL_BINARY;

test.skipIf(!binary)("loopback CBOR reads on a real fork cannot create a missing database or change its catalog", async () => {
  const dir = await mkdtemp(join(tmpdir(), "test-kit-host-preview-"));
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const handle = probe.address();
  if (!handle || typeof handle === "string") throw new Error("disposable fixture has no listen port");
  const port = handle.port;
  await new Promise<void>((done, reject) => probe.close((error) => error ? reject(error) : done()));
  const base = `http://127.0.0.1:${port}`;
  const credentials = { username: "root", password: "disposable-preview-fixture" };
  const child = Bun.spawn([binary!, "start", "--allow-all", "--deny-guests", "--log", "none",
    "--bind", `127.0.0.1:${port}`, "--user", credentials.username, "--pass", credentials.password, `rocksdb://${dir}/db`],
  { stdout: "ignore", stderr: "ignore" });
  const admin = new Surreal();
  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(base + "/ready", { signal: AbortSignal.timeout(500) })).ok) { up = true; break; } }
      catch { /* wait for the disposable server */ }
      await Bun.sleep(75);
    }
    expect(up).toBeTrue();
    await admin.connect(base.replace("http", "ws") + "/rpc", { reconnect: false });
    await admin.signin(credentials);
    await admin.query("DEFINE NAMESPACE IF NOT EXISTS main; USE NS main; DEFINE DATABASE IF NOT EXISTS _system; DEFINE DATABASE ws_preview;").collect();
    await admin.use({ namespace: "main", database: "ws_preview" });
    await admin.query("CREATE user:read_probe SET subject='synthetic-fixture';").collect();
    const before = await admin.query("INFO FOR NS; INFO FOR DB;").collect();
    const read = hostPreviewReadRpc({ ...credentials, url: base + "/rpc", signal: AbortSignal.timeout(10_000) });
    const rows = await read("ws_preview").query("SELECT subject FROM ONLY $id;", { id: new StringRecordId("user:read_probe") });
    expect(rows).toEqual([{ subject: "synthetic-fixture" }]);
    await expect(read("ws_absent").query("SELECT subject FROM user LIMIT 501;")).rejects.toThrow("unexpected_rpc_result");
    await expect(read("ws_preview").query("DELETE user:read_probe;")).rejects.toThrow("unsafe_sql");
    expect(await admin.query("INFO FOR NS; INFO FOR DB;").collect()).toEqual(before);
    expect(await admin.query("SELECT subject FROM ONLY user:read_probe;").collect()).toEqual(rows);
  } finally {
    await admin.close();
    child.kill("SIGTERM");
    await child.exited;
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
