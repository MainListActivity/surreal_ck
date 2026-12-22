import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, mkdir, access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StringRecordId, Surreal } from "surrealdb";

test.skipIf(!process.env.SURREAL_BINARY && process.env.CLAIMS_DISPOSABLE_TIKV !== "1")("durable claims: SIGKILL after PUT, lost committed HTTP response, simultaneous double click each produce one manager-visible attachment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "synthetic-claim-"));
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port; listener.stop(true);
  // Opt-in is exclusively for scripts/ci/tikv-drain-fixture.sh, which owns this
  // disposable loopback endpoint and its fixed synthetic credentials.
  const tikv = process.env.CLAIMS_DISPOSABLE_TIKV === "1";
  const base = tikv ? new URL(process.env.SURREAL_PROVISIONING_TIKV_HTTP!).host : `127.0.0.1:${port}`;
  if (!/^127\.0\.0\.1:\d+$/.test(base)) throw Error("disposable loopback fixture required");
  const username = tikv ? "root" : "fixture", password = tikv ? "root" : crypto.randomUUID(), url = `ws://${base}/rpc`;
  const root = new Surreal(), manager = new Surreal();
  const db = tikv ? null : Bun.spawn([process.env.SURREAL_BINARY!, "start", "--allow-all", "--bind", base, "--user", "fixture",
    "--pass", password, "memory"], { stdout: "ignore", stderr: "ignore" });
  const namespace = "qa", database = "ws_claim_crash", objects = join(dir, "objects");
  const worker = (action: string, scenario = "fixture", label = "single") => Bun.spawn([process.execPath,
    join(import.meta.dir, "../../test/fixtures/claims-attachment-crash-worker.ts"), action, scenario === "fixture" ? objects : join(dir, scenario, "objects"), url, scenario, label],
    { stdout: "pipe", stderr: "inherit", env: { PATH: process.env.PATH, SYNTHETIC_FIXTURE_PASSWORD: password, SYNTHETIC_FIXTURE_USER: username } });
  const httpWorkers: ReturnType<typeof worker>[] = [];
  let stopped: ReturnType<typeof worker> | undefined;
  try {
    let ready = false;
    for (let n = 0; n < 140; n++) {
      if (await fetch(`http://${base}/health`).then(r => r.ok, () => false)) { ready = true; break; }
      if (db && db.exitCode !== null) break;
      await Bun.sleep(50);
    }
    expect(ready).toBe(true);
    await root.connect(url, { namespace, database, authentication: { username, password } });
    await root.query(`DEFINE FUNCTION fn::current_user() { RETURN $auth; };
      DEFINE TABLE fixture_manager SCHEMALESS PERMISSIONS FOR select WHERE id = $auth.id;
      CREATE fixture_manager:only;
      DEFINE ACCESS test_manager ON DATABASE TYPE RECORD SIGNIN (SELECT * FROM fixture_manager:only)
        DURATION FOR SESSION 5m;`).collect();
    for (const file of ["051-claims-portal.surql", "097-claims-upload-intent.surql"]) {
      await root.query(await readFile(join(import.meta.dir, "../../../shared/sql/workspace-template", file), "utf8")).collect();
    }
    await root.query("CREATE claim_submission:fixture SET roster_id = creditor_roster:fixture, identity_code = 'SYNTHETIC', status = 'draft';").collect();
    await manager.connect(url, { namespace, database });
    await manager.signin({ namespace, database, access: "test_manager", variables: {} });
    const visible = async () => (await manager.query<[{ id: unknown; byte_size: number }[]]>(
      "SELECT id, byte_size FROM claim_attachment WHERE submission_id = claim_submission:fixture;").collect())[0];
    const state = async () => (await root.query<[string[]]>("SELECT VALUE state FROM claim_upload_intent;").collect())[0];
    stopped = worker("die-after-put");
    const checkpoint = await Promise.race([
      stopped.stdout.getReader().read(), Bun.sleep(8000).then(() => { throw Error("durable PUT not reached"); }),
    ]);
    expect(new TextDecoder().decode(checkpoint.value).trim()).toBe("object-fsynced");
    stopped.kill("SIGKILL"); await stopped.exited;
    expect(stopped.signalCode).toBe("SIGKILL");
    expect(await state()).toEqual(["pending"]);
    expect(await visible()).toEqual([]);
    const files = await readdir(objects);
    expect(files).toHaveLength(1);
    expect(await readFile(join(objects, files[0]!), "utf8")).toBe("synthetic claim evidence");
    // Only advance the due time, never the production state or canonical registration.
    await root.query("UPDATE claim_upload_intent SET next_check = time::now() - 1s;").collect();
    expect(await worker("read-unknown").exited).toBe(0);
    expect(await state()).toEqual(["pending"]);
    expect(await visible()).toEqual([]);
    expect(await readdir(objects)).toEqual(files);
    await root.query("UPDATE claim_upload_intent SET next_check = time::now() - 1s;").collect();
    expect(await worker("reconcile").exited).toBe(0);
    expect(await state()).toEqual(["ready"]);
    const result = await visible();
    expect(result).toHaveLength(1);
    expect(result[0]?.byte_size).toBe(Buffer.byteLength("synthetic claim evidence"));
    expect(await worker("retry").exited).toBe(0);
    expect(await visible()).toEqual(result);
    expect(await readdir(objects)).toEqual(files);

    // Isolated submissions + object prefixes for ACK loss and two real requests.
    const startHttp = async (action: string, scenario: string, label?: string) => {
      const proc = worker(action, scenario, label);
      httpWorkers.push(proc);
      const { value } = await proc.stdout.getReader().read();
      const portText = new TextDecoder().decode(value).trim();
      expect(portText).toMatch(/^\d+$/);
      return { proc, url: "http://127.0.0.1:" + portText };
    };
    const post = (url: string) => fetch(url, { method: "POST", headers: { "Idempotency-Key": "a".repeat(64) },
      body: "synthetic claim evidence", signal: AbortSignal.timeout(12000) });
    const waitFor = async (...files: string[]) => {
      for (let i = 0; i < 300; i++) {
        if ((await Promise.all(files.map(file => access(file).then(() => true, () => false)))).some(Boolean)) return;
        await Bun.sleep(25);
      }
      throw Error("fixture never reached " + files.map(file => file.split("/").pop()).join(" or "));
    };
    for (const scenario of ["lost_ack", "race"]) {
      await mkdir(join(dir, scenario));
      const sid = new StringRecordId("claim_submission:" + scenario);
      await root.query("CREATE $sid SET roster_id=type::record('creditor_roster', $name), identity_code='SYNTHETIC', status='draft';", { sid, name: scenario }).collect();
      const managerIds = async () => (await manager.query<[unknown[]]>(
        "SELECT VALUE id FROM claim_attachment WHERE submission_id=$sid;", { sid }).collect())[0].map(String);
      const keyFiles = () => readdir(join(dir, scenario, "objects"));
      if (scenario === "lost_ack") {
        const child = await startHttp("http-drop-ack", scenario);
        const request = post(child.url).then(() => "response", () => "disconnected");
        const flag = join(dir, scenario, "committed");
        await waitFor(flag);
        const original = await readFile(flag, "utf8");
        expect(await managerIds()).toEqual([original]);
        child.proc.kill("SIGKILL"); await child.proc.exited;
        expect(await request).toBe("disconnected");
        const replay = await post((await startHttp("http-normal", scenario)).url);
        expect(replay.status).toBe(200);
        expect(await replay.json()).toEqual({ id: original });
        expect(await managerIds()).toEqual([original]);
      } else {
        const a = await startHttp("http-race", scenario, "a"), b = await startHttp("http-race", scenario, "b");
        const responses = Promise.all([post(a.url), post(b.url)]);
        // Hold the winning PUT while both requests have arrived in separate processes.
        // A write lease suppresses a second transfer of the same evidence bytes.
        await Promise.all(["a","b"].map(label => waitFor(join(dir, scenario, "request-" + label))));
        await waitFor(...["a","b"].map(label => join(dir, scenario, "put-" + label)));
        // Prove the other process considered the same PENDING intent while the
        // destination was still absent, rather than merely retrying after READY.
        await waitFor(...["a","b"].map(label => join(dir, scenario, "observed-missing-" + label)));
        await writeFile(join(dir, scenario, "both-put-go"), "");
        const ids = [];
        for (const response of await responses) {
          if (response.status === 503) {
            expect(await response.json()).toEqual({ pending: true });
          } else {
            expect(response.status).toBe(200);
            ids.push((await response.json()).id);
          }
        }
        const replay = await post((await startHttp("http-normal", scenario)).url);
        expect(replay.status).toBe(200);
        const original = (await replay.json()).id;
        expect(ids.every(id => id === original)).toBe(true);
        expect((await readdir(join(dir, scenario))).filter(name => name.startsWith("put-"))).toHaveLength(1);
        expect(await managerIds()).toEqual([original]);
      }
      expect((await root.query<[string[]]>("SELECT VALUE state FROM claim_upload_intent WHERE submission_id=$sid;", { sid }).collect())[0]).toEqual(["ready"]);
      const keys = await keyFiles();
      expect(keys).toHaveLength(1);
      expect(await readFile(join(dir, scenario, "objects", keys[0]!), "utf8")).toBe("synthetic claim evidence");
    }
  } finally {
    for (const proc of httpWorkers) if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGKILL");
    await Promise.all(httpWorkers.map(proc => proc.exited));
    if (stopped && stopped.exitCode === null && !stopped.signalCode) stopped.kill("SIGKILL");
    await Promise.allSettled([root.close(), manager.close()]);
    if (db) { db.kill(); await db.exited; }
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);

import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { materializeWorkspaceMigrationSql } from "../db/workspace-migration-execution";
import { ClaimsPortalService } from "./service";

test.skipIf(process.env.CLAIMS_DISPOSABLE_TIKV !== "1")("107 server writing during 108 on populated TiKV", async () => {
  const host = new URL(process.env.SURREAL_PROVISIONING_TIKV_HTTP!).host;
  if (!/^127\.0\.0\.1:\d+$/.test(host)) throw Error("loopback required");
  const scripts = await loadTemplateScripts({oidcJwksUrl:"https://example.test/jwks"});
  expect(scripts.at(-1)?.version).toBe(107);
  const migration = await readFile(join(import.meta.dir,"../../test/fixtures/108-paper-claims.surql"),"utf8");
  const results = [];
  for (let round=1;round<=5;round++) {
    const database = "ws_intake_test_"+round;
    const admin = new Surreal(), old = new Surreal();
    const config = {namespace:"qa",database,authentication:{username:"root",password:"root"}};
    try {
      await admin.connect("ws://"+host+"/rpc",config);
      const db = {query:(sql:string,params?:Record<string,unknown>)=>admin.query(sql,params).collect()};
      for (const script of scripts) await db.query(await materializeWorkspaceMigrationSql(db,script));
      await db.query(`UPSERT schema_version:current SET version=107;
        CREATE claim_submission:prior SET roster_id=creditor_roster:prior,identity_code='OLD',status='submitted',submitted_at=time::now();
        CREATE claim_attachment:prior SET submission_id=claim_submission:prior,attachment_type="contract",file_name="old.pdf",content_type="application/pdf",byte_size=14,storage_key="qa/old",uploaded_at=time::now();
        CREATE claim_submission:live SET roster_id=creditor_roster:live,identity_code='LIVE',status='draft';`);
      await old.connect("ws://"+host+"/rpc",config);
      let ddlMs=0, writes=0, errors=0, stop=false, resolve!:()=>void;
      const started=new Promise<void>(r=>{resolve=r});
      const service=new ClaimsPortalService({getSession:async()=>({query:async(sql,params)=>{
        const p=old.query(sql,params).collect();
        if(writes>0 && sql.includes("UPDATE $id SET")) resolve();
        return p;
      }})});
      const save=async()=>{await service.saveDraft({workspaceDb:database,rosterId:"creditor_roster:live",draft:{principal:writes+1}});writes++};
      await save();
      const writer=(async()=>{while(!stop)try{await save()}catch(e){errors++;if(errors===1)console.log("writer error",String(e));if(errors>10)break}})();
      await started;
      const start=performance.now();
      try {
        await db.query(migration);
        await db.query("UPSERT schema_version:current SET version=108");
      } finally {ddlMs=Math.round(performance.now()-start);stop=true;await writer}
      const elapsed=Math.round(performance.now()-start);
      await save();
      const read=await db.query("SELECT VALUE principal FROM claim_submission:live; SELECT VALUE file_name FROM claim_attachment:prior; SELECT VALUE status FROM claim_submission:prior; SELECT VALUE version FROM schema_version:current;");
      expect(read).toEqual([[writes],["old.pdf"],["submitted"],[108]]);
      console.log("paper108",JSON.stringify({round,ddlMs,elapsed,writes,errors}));
      results.push(errors);
    } finally {await Promise.all([admin.close(),old.close()])}
  }
  expect(results).toEqual([0,0,0,0,0]);
}, 540000);
