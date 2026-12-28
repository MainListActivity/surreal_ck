import { afterEach, describe, expect, test } from "bun:test";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { StringRecordId, Surreal } from "surrealdb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { homedir } from "node:os";
import { createEmployeeLifecycle } from "../../ai/office/employee-lifecycle";
import type { EmployeeRuntime } from "../../ai/office/employee-runtime";
import type { EmployeeLifecycleDeps } from "../../ai/office/employee-lifecycle";

/** Genuine local user/receipt records; the post-retirement stage is redirected to a
 * separate non-authentication fixture table containing inert markers. No employee
 * credential is inserted, read or used for authentication. Local admin uses the
 * repository's normal signed test session, scoped only to the throwaway database. */
const opened: Surreal[] = [];
const fixtureCleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((db) => db.close()));
  for (const cleanup of fixtureCleanup.splice(0)) await cleanup();
});

type Fixture = {
  url: string;
  namespace: string;
  database: string;
  issuer: string;
  privateKey: CryptoKey;
  root: Surreal;
  openRoot: () => Promise<Surreal>;
};

async function setupFixture(): Promise<Fixture> {
  const port = 23000 + Math.floor(Math.random() * 10000);
  const tikv=process.env.RUN_LOCAL_EMPLOYEE_RETIREMENT_TIKV==="1" ? process.env.SURREAL_PROVISIONING_TIKV_HTTP : undefined;
  if(process.env.RUN_LOCAL_EMPLOYEE_RETIREMENT_TIKV==="1" && !/^http:\/\/127\.0\.0\.1:\d+$/u.test(tikv??"")) throw new Error("test-only fixture endpoint required");
  const username=tikv?"root":"test",password=tikv?"root":crypto.randomUUID();
  const keys = await generateKeyPair("ES256");
  const publicKey = await exportJWK(keys.publicKey);
  const jwks = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ keys: [{ ...publicKey, kid: "fixture", alg: "ES256", use: "sig" }] }),
  });
  const issuer = `http://127.0.0.1:${jwks.port}`;
  const binary = process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`;
  const proc = tikv?undefined:Bun.spawn(
    [binary, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", username, "--pass", password, "memory"],
    { stdout: "ignore", stderr: "ignore" },
  );
  const namespace = tikv?`retire_${crypto.randomUUID().replaceAll("-", "")}`:"main";
  const database = "ws_retire_fixture";
  const root = new Surreal();
  opened.push(root);
  try {
    for (let i = 0; !tikv && i < 50; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* startup */ }
      await Bun.sleep(50);
    }
    const url = tikv?`${tikv.replace(/^http/,"ws")}/rpc`:`ws://127.0.0.1:${port}/rpc`;
    await root.connect(url);
    await root.signin({ username, password });
    await root.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS ${database}; USE DB ${database};`);
    await root.use({ namespace, database });
    for (const script of await loadTemplateScripts({ oidcJwksUrl: `${issuer}/jwks` })) {
      await root.query(script.sql).collect();
    }
    // 模板 001 的 admin AUTHENTICATE 在"首次建用户"的 IF 块里把 CREATE 的记录
    // 当成块值返回，3.2.3 本地引擎会因此拒掉当次 authenticate（第二次即放行）。
    // 预建管理员记录绕开这个一次性边角，让测试聚焦生命周期本身。
    await root.query(`CREATE user:owner CONTENT {
      subject: "owner-sub", email: "owner@example.test", display_name: "owner@example.test",
      kind: "human", is_admin: true, last_seen_at: time::now()
    };`);
    fixtureCleanup.push(async () => { if(proc){proc.kill("SIGTERM"); console.log("RETIRE_FIXTURE_EXIT", await proc.exited);} jwks.stop(true); });
    const openRoot=async()=>{
      const db=new Surreal(); opened.push(db); await db.connect(url); await db.signin({username,password});
      await db.use({namespace,database}); return db;
    };
    await root.query(`DEFINE TABLE retirement_stage_fixture SCHEMAFULL PERMISSIONS NONE;
      DEFINE FIELD employee ON TABLE retirement_stage_fixture TYPE record<user>;
      DEFINE FIELD secret ON TABLE retirement_stage_fixture TYPE string;
      DEFINE FIELD created_at ON TABLE retirement_stage_fixture TYPE datetime;
      DEFINE FIELD rotated_at ON TABLE retirement_stage_fixture TYPE option<datetime>;
      DEFINE INDEX employee_unique ON TABLE retirement_stage_fixture COLUMNS employee UNIQUE;`).collect();
    return { url, namespace, database, issuer, privateKey: keys.privateKey, root,openRoot };
  } catch (cause) {
    proc?.kill();
    jwks.stop(true);
    throw cause;
  }
}

async function jwtSession(fixture: Fixture, input: { sub: string; ac: "admin" | "participant" }): Promise<Surreal> {
  const token = await new SignJWT({
    ns: fixture.namespace,
    db: fixture.database,
    ac: input.ac,
    RL: input.ac === "admin" ? ["Owner"] : ["Editor"],
    email: `${input.sub}@example.test`,
  })
    .setSubject(input.sub)
    .setIssuer(fixture.issuer)
    .setExpirationTime("120s")
    .setIssuedAt()
    .setProtectedHeader({ alg: "ES256", kid: "fixture" })
    .sign(fixture.privateKey);
  const db = new Surreal();
  opened.push(db);
  await db.connect(fixture.url);
  await db.authenticate(token);
  return db;
}

type StageMode = "normal" | "reject-once" | "unknown-once";
function stageFixture(fixture: Fixture, mode: StageMode="normal", hooks?: {beforeInsert?:()=>Promise<void>;afterInsert?:()=>Promise<void>;beforeFinish?:()=>Promise<void>;delayFirstFinish?:boolean}) {
  let attempts=0,committed=0,generated=0,fail=mode!=="normal";
  const rootSession: EmployeeLifecycleDeps["rootSession"]=async database=>{
    expect(database).toBe(fixture.database);
    const db=await fixture.openRoot();
    return { async query<R extends unknown[] = unknown[]>(sql: string, params?: Record<string,unknown>): Promise<R> {
      const finish=sql.includes("CREATE $receipt CONTENT"), insertion=sql.includes("INSERT INTO employee_credential");
      const ordinal=finish?++attempts:0;
      if(finish){await hooks?.beforeFinish?.();if(fail&&mode==="reject-once"){fail=false;throw new Error("synthetic stage unavailable");}}
      if(insertion) await hooks?.beforeInsert?.();
      // Only the credential stage is a substitute. The receipt table and the transaction
      // including it are the genuine migrated local database definitions.
      let rewritten=sql.replaceAll("employee_credential","retirement_stage_fixture");
      if(finish&&hooks?.delayFirstFinish&&ordinal===1)rewritten=rewritten.replace("LET $at=time::now();","SLEEP 200ms; LET $at=time::now();");
      const bindings={...params};
      if(bindings.credential) bindings.credential=new StringRecordId(String(bindings.credential).replace("employee_credential:","retirement_stage_fixture:"));
      const result=await db.query<R>(rewritten,bindings).collect();
      if(insertion) await hooks?.afterInsert?.();
      if(finish){committed++;if(fail&&mode==="unknown-once"){fail=false;throw new Error("synthetic reply lost");}}
      return result;
    }};
  };
  return {rootSession,generateSecret:()=>`inert-fixture-stage-marker-${++generated}`,snapshot:()=>({attempts,committed,generated})};
}
function runtimeFixture(rejectOnce=false){
  let attempts=0,completed=0,registered=0;
  const runtime: Pick<EmployeeRuntime,"register"|"close">={
    async register(){registered++;},
    async close(_database,_id,options){expect(options?.forgetSecret).toBe(true);attempts++;if(rejectOnce){rejectOnce=false;throw new Error("synthetic runtime close unavailable");}completed++;}
  };
  return {runtime,snapshot:()=>({attempts,completed,registered})};
}
async function employee(f: Fixture,key:string,initial:"active"|"paused"|"provisioning"|"retired", hasStage:boolean){
  const admin=await jwtSession(f,{sub:"owner-sub",ac:"admin"});
  const record=new StringRecordId(`user:${key}`);
  const profile=initial==="provisioning"?{}:{status:initial};
  await admin.query(`CREATE $record CONTENT {email:$email,subject:$subject,kind:'virtual',is_admin:false,display_name:'Synthetic retirement',virtual_profile:$profile};`,
    {record,email:`${key}@example.invalid`,subject:key,profile}).collect();
  if(initial==="retired") await f.root.query("UPDATE $record SET disabled_at=time::now();",{record}).collect();
  if(hasStage) await f.root.query(`CREATE retirement_stage_fixture SET employee=$record, secret='inert-stage-marker',created_at=time::now(),rotated_at=time::now();`,{record}).collect();
  return record;
}
async function readback(f:Fixture,record:StringRecordId){
  const [rows,receipts,stage,actual]=await f.root.query<[Record<string,unknown>[],Record<string,unknown>[],Record<string,unknown>[],{n:number}[]]>(`
    SELECT virtual_profile.status AS status,virtual_profile.retirement_id AS retirement_id,virtual_profile.retirement_source AS source,disabled_at FROM $record;
    SELECT employee,retirement_id,source,outcome,verified_at FROM employee_retirement_receipt WHERE employee=$record;
    SELECT id,rotated_at FROM retirement_stage_fixture WHERE employee=$record;
    SELECT count() AS n FROM employee_credential WHERE employee=$record GROUP ALL;`,{record}).collect();
  return JSON.parse(JSON.stringify({user:rows[0],receipts,stage,actualCredentialRows:actual[0]?.n??0}));
}
function lifecycle(f:Fixture,stage:ReturnType<typeof stageFixture>,runtime:ReturnType<typeof runtimeFixture>,callerSession?:EmployeeLifecycleDeps["callerSession"]){
  return createEmployeeLifecycle({resolveWorkspace:async slug=>slug==="fixture-only"?{dbName:f.database}:null,
    callerSession:callerSession??(async()=>jwtSession(f,{sub:"owner-sub",ac:"admin"})),rootSession:stage.rootSession,
    generateSecret:stage.generateSecret,runtime:runtime.runtime,sessionTtlSeconds:3600});
}
function gate(){let release!:()=>void;const promise=new Promise<void>(resolve=>{release=resolve;});return {promise,release};}

describe("employee retirement receipt on isolated real database",()=>{
  for(const initial of ["active","paused"] as const) test(`${initial}: first state persists; rejected stage resumes from receipt`,async()=>{
    const f=await setupFixture(), record=await employee(f,`retire_${initial}`,initial,true), stage=stageFixture(f,"reject-once"), runtime=runtimeFixture();
    const before=await readback(f,record);
    await expect(lifecycle(f,stage,runtime).retire("fixture-only",String(record),"owner-sub")).rejects.toThrow("synthetic stage unavailable");
    const partial=await readback(f,record);
    expect(partial.user).toMatchObject({status:"retired",source:initial});expect(partial.user.retirement_id).toBeTruthy();expect(partial.user.disabled_at).toBeTruthy();
    expect(partial.receipts).toEqual([]);expect(partial.stage).toEqual(before.stage);expect(partial.actualCredentialRows).toBe(0);
    const resumed=await lifecycle(f,stage,runtime).retire("fixture-only",String(record),"owner-sub");
    expect(resumed.kind).toBe("ok");if(resumed.kind!=="ok")throw new Error("unexpected result");expect(resumed.credentialsExpireBy).toBeTruthy();
    const completed=await readback(f,record);expect(completed.user).toEqual(partial.user);expect(completed.receipts).toHaveLength(1);
    expect(completed.receipts[0]).toMatchObject({retirement_id:partial.user.retirement_id,source:initial,outcome:"rotated"});
    expect(completed.stage[0].rotated_at).not.toBe(before.stage[0].rotated_at);expect(completed.actualCredentialRows).toBe(0);
    expect(await lifecycle(f,stage,runtime).retire("fixture-only",String(record),"owner-sub")).toEqual(resumed);
    expect(await readback(f,record)).toEqual(completed);expect(stage.snapshot()).toMatchObject({attempts:2,committed:1});
    console.info("RETIRE_RECEIPT",JSON.stringify({initial,stable:true,receipt:completed.receipts[0].outcome,...stage.snapshot(),actualCredentialRows:0}));
  },60000);
  test("committed local stage with unknown response and subsequent runtime failure does not repeat stage",async()=>{
    const f=await setupFixture(),record=await employee(f,"unknown_stage","active",true),stage=stageFixture(f,"unknown-once"),runtime=runtimeFixture(true);
    await expect(lifecycle(f,stage,runtime).retire("fixture-only",String(record),"owner-sub")).rejects.toThrow("synthetic reply lost");
    const persisted=await readback(f,record);expect(persisted.receipts).toHaveLength(1);expect(runtime.snapshot().attempts).toBe(0);
    await expect(lifecycle(f,stage,runtime).retire("fixture-only",String(record),"owner-sub")).rejects.toThrow("synthetic runtime close unavailable");
    expect(await readback(f,record)).toEqual(persisted);
    const result=await lifecycle(f,stage,runtime).retire("fixture-only",String(record),"owner-sub");expect(result.kind).toBe("ok");
    expect(await readback(f,record)).toEqual(persisted);expect(stage.snapshot()).toMatchObject({attempts:1,committed:1});
    expect(runtime.snapshot()).toMatchObject({attempts:2,completed:1});expect(persisted.actualCredentialRows).toBe(0);
  },60000);
  test("absent receipt cannot certify a conflicting credential on replay", async () => {
    const f = await setupFixture();
    const record = await employee(f, "absent_drift", "provisioning", false);
    const stage = stageFixture(f), runtime = runtimeFixture();
    const retire = () => lifecycle(f, stage, runtime).retire("fixture-only", String(record), "owner-sub");
    expect((await retire()).kind).toBe("ok");
    await f.root.query("CREATE retirement_stage_fixture SET employee=$record, secret='inert-stage-marker', created_at=time::now();", { record }).collect();
    const before = await readback(f, record);
    expect(before.stage).toHaveLength(1);
    expect(await retire()).toEqual({ kind: "retirement-unverified" });
    expect(await readback(f, record)).toEqual(before);
    expect(stage.snapshot()).toMatchObject({ attempts: 1, committed: 1, generated: 0 });
  }, 60000);
  test("provisioning without a stage receives a stable absent receipt and no generation",async()=>{
    const f=await setupFixture(),record=await employee(f,"empty_provisioning","provisioning",false),stage=stageFixture(f),runtime=runtimeFixture();
    const first=await lifecycle(f,stage,runtime).retire("fixture-only",String(record),"owner-sub");
    expect(first.kind).toBe("ok");if(first.kind!=="ok")throw new Error("unexpected result");expect(first.credentialsExpireBy).toBeUndefined();
    const after=await readback(f,record);expect(after.user).toMatchObject({status:"retired",source:"provisioning"});expect(after.receipts).toHaveLength(1);
    expect(after.receipts[0]).toMatchObject({outcome:"absent",retirement_id:after.user.retirement_id});expect(after.stage).toEqual([]);expect(after.actualCredentialRows).toBe(0);
    expect(await lifecycle(f,stage,runtime).retire("fixture-only",String(record),"owner-sub")).toEqual(first);expect(await readback(f,record)).toEqual(after);
    expect(stage.snapshot()).toEqual({attempts:1,committed:1,generated:0});
  },60000);
  test("historical retirement and active source without stage remain unverified",async()=>{
    const f=await setupFixture(),legacy=await employee(f,"legacy_retired","retired",true),active=await employee(f,"missing_stage","active",false),stage=stageFixture(f),runtime=runtimeFixture();
    const before=await readback(f,legacy);
    expect(await lifecycle(f,stage,runtime).retire("fixture-only",String(legacy),"owner-sub")).toEqual({kind:"retirement-unverified"});expect(await readback(f,legacy)).toEqual(before);
    expect(await lifecycle(f,stage,runtime).retire("fixture-only",String(active),"owner-sub")).toEqual({kind:"retirement-unverified"});
    const after=await readback(f,active);expect(after.user).toMatchObject({status:"retired",source:"active"});expect(after.receipts).toEqual([]);expect(after.actualCredentialRows).toBe(0);
    expect(stage.snapshot()).toEqual({attempts:0,committed:0,generated:0});expect(runtime.snapshot().attempts).toBe(0);
  },60000);
  test("separate instances with stale admin read preserve first retirement and receipt",async()=>{
    const f=await setupFixture(),record=await employee(f,"stale_read","active",true),stage=stageFixture(f),runtime=runtimeFixture();
    const read=gate(),release=gate();let stalled=false;
    const caller:EmployeeLifecycleDeps["callerSession"]=async()=>{
      const session=await jwtSession(f,{sub:"owner-sub",ac:"admin"});return {close:()=>session.close(),async query<R extends unknown[]>(sql:string,params?:Record<string,unknown>){
        const r=await session.query<R>(sql,params).collect();if(!stalled&&sql.startsWith("SELECT id, subject, display_name")){stalled=true;read.release();await release.promise;}return r;
      }};
    };
    const old=lifecycle(f,stage,runtime,caller).retire("fixture-only",String(record),"owner-sub");await read.promise;
    const winner=await lifecycle(f,stage,runtime).retire("fixture-only",String(record),"owner-sub");expect(winner.kind).toBe("ok");
    const persisted=await readback(f,record);release.release();const late=await old;expect(late).toEqual(winner);
    expect(await readback(f,record)).toEqual(persisted);expect(stage.snapshot()).toMatchObject({attempts:1,committed:1});expect(persisted.actualCredentialRows).toBe(0);
  },60000);
  test("an interrupted first opening cannot activate or introduce a late stage after absent receipt",async()=>{
    const f=await setupFixture(),ready=gate(),release=gate(),stage=stageFixture(f,"normal",{beforeInsert:async()=>{ready.release();await release.promise;}}),runtime=runtimeFixture();
    const open=lifecycle(f,stage,runtime).provision({slug:"fixture-only",callerToken:"owner-sub",requestKey:"synthetic-open"}).then(result=>({result}),error=>({error}));
    await ready.promise;
    const [rows]=await f.root.query<[{id:unknown}[]]>("SELECT id FROM user WHERE kind='virtual';").collect();expect(rows).toHaveLength(1);
    const record=new StringRecordId(String(rows[0]!.id));const retired=await lifecycle(f,stage,runtime).retire("fixture-only",String(record),"owner-sub");expect(retired.kind).toBe("ok");
    const persisted=await readback(f,record);expect(persisted.receipts[0].outcome).toBe("absent");release.release();
    const result=await open;expect("error" in result).toBe(true);
    expect(await readback(f,record)).toEqual(persisted);expect(runtime.snapshot().registered).toBe(0);expect(persisted.actualCredentialRows).toBe(0);
  },60000);
  test("two independent receipt transactions converge after an actual commit race",async()=>{
    const f=await setupFixture(),record=await employee(f,"receipt_race","active",true),ready=gate(),release=gate(),runtime=runtimeFixture();
    // First claim the legitimate source in the actual user row, but fail before the stage.
    await expect(lifecycle(f,stageFixture(f,"reject-once"),runtime).retire("fixture-only",String(record),"owner-sub")).rejects.toThrow("synthetic stage unavailable");
    const original=await readback(f,record);expect(original.receipts).toEqual([]);
    let waiting=0;const stage=stageFixture(f,"normal",{delayFirstFinish:true,beforeFinish:async()=>{if(++waiting===2)ready.release();await release.promise;}});
    const run=()=>lifecycle(f,stage,runtime).retire("fixture-only",String(record),"owner-sub");
    const a=run(),b=run();await ready.promise;release.release();
    const results=await Promise.allSettled([a,b]);
    // Different storage engines can serialize or conflict; the successful durable stage
    // and receipt must be singular, and any losing request can safely re-read the proof.
    expect(results.filter(x=>x.status==="fulfilled").length).toBeGreaterThan(0);
    const persisted=await readback(f,record);expect(persisted.user).toEqual(original.user);expect(persisted.receipts).toHaveLength(1);
    expect(stage.snapshot()).toMatchObject({attempts:2,committed:1});expect(persisted.actualCredentialRows).toBe(0);
    expect((await run()).kind).toBe("ok");expect(await readback(f,record)).toEqual(persisted);
    console.info("RETIRE_CONCURRENT",JSON.stringify({results:results.map(x=>x.status==="fulfilled"?"fulfilled":{kind:x.reason?.name,description:String(x.reason?.message??"").slice(0,160)}),...stage.snapshot(),actualCredentialRows:0}));
  },60000);
  test("a first opening whose stage committed before retirement cannot reactivate afterwards",async()=>{
    const f=await setupFixture(),ready=gate(),release=gate(),stage=stageFixture(f,"normal",{afterInsert:async()=>{ready.release();await release.promise;}}),runtime=runtimeFixture();
    const open=lifecycle(f,stage,runtime).provision({slug:"fixture-only",callerToken:"owner-sub",requestKey:"synthetic-committed-open"});
    await ready.promise;const [rows]=await f.root.query<[{id:unknown}[]]>("SELECT id FROM user WHERE kind='virtual';").collect();
    const record=new StringRecordId(String(rows[0]!.id));const result=await lifecycle(f,stage,runtime).retire("fixture-only",String(record),"owner-sub");expect(result.kind).toBe("ok");
    const persisted=await readback(f,record);expect(persisted.receipts[0].outcome).toBe("rotated");release.release();
    const resumed=await open;expect(resumed.kind).toBe("ok");if(resumed.kind!=="ok")throw new Error("unexpected result");expect(resumed.employee.status).toBe("retired");
    expect(await readback(f,record)).toEqual(persisted);expect(runtime.snapshot().registered).toBe(0);expect(persisted.actualCredentialRows).toBe(0);
  },60000);
});
