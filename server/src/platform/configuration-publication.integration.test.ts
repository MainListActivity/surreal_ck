import { afterAll, beforeAll, expect, test } from "bun:test";
import { createServer } from "node:net";
import { Surreal } from "surrealdb";
import { ensureSystemSchema } from "../db/system-schema";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { PlatformSecretStore } from "./secret-store";

// 使用现有真库测试的公开固定虚构 fixture key；业务值只是无意义的示例文案，不是凭据。
const enabled = process.env.RUN_LOCAL_SURREALDB_SECRET_STORE_TESTS === "1";
const localTest = test.skipIf(!enabled);
const testTiKV = process.env.SURREAL_PLATFORM_CONFIG_TIKV === "1";
const fixtureKey = "a".repeat(64);
let endpoint = "";
let proc: ReturnType<typeof Bun.spawn> | null = null;
let root: Surreal;
let writer: Surreal;
let competitor: Surreal;
let store: PlatformSecretStore;
const sessions: Surreal[] = [];
const namespace = "local_platform_config_e1";
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("port unavailable"));
      server.close(() => resolve(address.port));
    });
  });
}
async function session(): Promise<Surreal> {
  const db = new Surreal();
  sessions.push(db);
  await db.connect(`${endpoint}/rpc`);
  await db.signin({ username: "root", password: "root" });
  await db.use({ namespace, database: "_system" });
  return db;
}
beforeAll(async () => {
  if (!enabled) return;
  if (testTiKV) {
    const http = new URL(process.env.SURREAL_PROVISIONING_TIKV_HTTP ?? "http://127.0.0.1:18099");
    if (http.protocol !== "http:" || http.hostname !== "127.0.0.1") throw new Error("Expected local TiKV fixture");
    const response = await fetch(new URL("/capabilities", http), { redirect: "error" });
    if (!response.ok) throw new Error("Local TiKV fixture unavailable");
    const capability = await response.json() as { storage?: { backend?: string; ready?: boolean } };
    if (capability.storage?.backend !== "tikv" || capability.storage.ready !== true) throw new Error("Expected ready TiKV fixture");
    endpoint = http.origin.replace(/^http/, "ws");
  } else {
    const port = await freePort();
    endpoint = `ws://127.0.0.1:${port}`;
    const binary = process.env.SURREAL_BINARY ?? "surreal";
    proc = Bun.spawn([binary, "start", "--no-banner", "--log", "none", "--bind", `127.0.0.1:${port}`,
      "--user", "root", "--pass", "root", "memory"], { stdout: "ignore", stderr: "ignore" });
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await Bun.spawn([binary, "is-ready", "--endpoint", endpoint], {stdout:"ignore",stderr:"ignore"}).exited === 0) break;
      await Bun.sleep(100);
    }
  }
  root = await session();
  await ensureSystemSchema(root, {namespace});
  writer = await session();
  competitor = await session();
  store = new PlatformSecretStore(fixtureKey, async () => writer);
}, testTiKV ? 180_000 : 60_000);

afterAll(async () => {
  await Promise.allSettled(sessions.map(db => db.close()));
  proc?.kill();
  if (proc) expect(await proc.exited).toBe(0);
});

async function aggregate(name: string) {
  const [records,events] = await root.query<[Array<{total:number}>,Array<{total:number}>]>(`
    SELECT count() AS total FROM platform_secret WHERE name = $name GROUP ALL;
    SELECT count() AS total FROM platform_secret_event WHERE secret_name = $name GROUP ALL;
  `,{name}).collect();
  return [records[0]?.total??0,events[0]?.total??0];
}
async function rejectAudit(name: string, run:()=>Promise<void>) {
  await root.query(`
    DEFINE EVENT fixture_config_audit_rejection ON TABLE platform_secret_event
      WHEN $event="CREATE" AND $after.secret_name=${JSON.stringify(name)}
      THEN { THROW "synthetic config audit rejection"; };
  `).collect();
  try { await run(); } finally {
    await root.query("REMOVE EVENT fixture_config_audit_rejection ON TABLE platform_secret_event;").collect();
  }
}

localTest("配置发布一致性：首次登记完整提交", async()=>{
  const name="fixture_config_initial";
  expect(await aggregate(name)).toEqual([0,0]);
  expect(await store.describe(name)).toBeNull();
  await rejectAudit(name,async()=>{
    const result=await store.put(name,"example text only",{actor:"fixture-operator",purpose:"fixture example",action:"seed",source:"fixture_local"})
      .then(()=>({code:"unexpected-success"}),(e:unknown)=>({code:(e as {code?:string}).code}));
    expect(result).toEqual({code:"secret-write-failed"});
    expect(await aggregate(name)).toEqual([0,0]);
    expect(await store.describe(name)).toBeNull();
  });
  const complete=await store.put(name,"example text only",{actor:"fixture-operator",purpose:"fixture example",action:"seed",source:"fixture_local"});
  expect(complete).toMatchObject({name,updatedBy:"fixture-operator"});
  expect(await aggregate(name)).toEqual([1,1]);
},30_000);

localTest("配置发布一致性：覆盖登记完整提交", async()=>{
  const name="fixture_config_existing";
  await store.put(name,"example text A",{actor:"fixture-operator-initial",purpose:"fixture first",action:"seed",source:"fixture_local"});
  expect(await aggregate(name)).toEqual([1,1]);
  expect(await store.describe(name)).toMatchObject({purpose:"fixture first",updatedBy:"fixture-operator-initial"});
  await rejectAudit(name,async()=>{
    const result=await store.put(name,"example text B",{actor:"fixture-operator-second",purpose:"fixture second",action:"seed",source:"fixture_local"})
      .then(()=>({code:"unexpected-success"}),(e:unknown)=>({code:(e as {code?:string}).code}));
    expect(result).toEqual({code:"secret-write-failed"});
    expect(await aggregate(name)).toEqual([1,1]);
    expect(await store.describe(name)).toMatchObject({purpose:"fixture first",updatedBy:"fixture-operator-initial"});
    const [rows]=await root.query<[Array<{total:number}>]>(
      "SELECT count() AS total FROM platform_secret_event WHERE secret_name=$name AND actor_subject='fixture-operator-second' GROUP ALL;",{name}).collect();
    expect(rows[0]?.total??0).toBe(0);
  });
  const complete=await store.put(name,"example text B",{actor:"fixture-operator-second",purpose:"fixture second",action:"seed",source:"fixture_local"});
  expect(complete).toMatchObject({name,updatedBy:"fixture-operator-second"});
  expect(await aggregate(name)).toEqual([1,2]);
},30_000);

localTest("配置发布一致性：实际提交竞争后完整重试", async()=>{
  const name = "fixture_config_compete";
  await store.put(name,"example text A",{actor:"fixture-initial",purpose:"fixture first",action:"seed",source:"fixture_local"});
  const other = new PlatformSecretStore(fixtureKey, async()=>competitor);
  let attempts=0;
  let conflicts=0;
  const ids:string[]=[];
  const contended = new PlatformSecretStore(fixtureKey, async()=>({
    async query(sql,params) {
      attempts++;
      ids.push(String(params?.eventId));
      if(attempts>1) return writer.query(sql,params).collect();
      expect(sql.includes("BEGIN TRANSACTION;")).toBe(true);
      expect(sql.includes("COMMIT TRANSACTION;")).toBe(true);
      // 执行实际原事务语句；仅在 SDK 提交前安排同一合成配置记录的另一个连接写入。
      const tx=await writer.beginTransaction();
      try {
        await tx.query(sql.replace("BEGIN TRANSACTION;","").replace("COMMIT TRANSACTION;",""),params).collect();
        await other.put(name,"example text B",{actor:"fixture-competing",purpose:"fixture competing",action:"seed",source:"fixture_local"});
        const error=await tx.commit().then(()=>null,(cause:unknown)=>cause);
        expect(isAtomicConflict(error)).toBe(true);
        conflicts++;
        expect(await aggregate(name)).toEqual([1,2]);
        expect(await other.describe(name)).toMatchObject({purpose:"fixture competing",updatedBy:"fixture-competing"});
        throw error;
      } finally {
        await tx.cancel().catch(()=>{ /* 已回滚事务不存在 */ });
      }
    },
  }));
  const result=await contended.put(name,"example text C",{actor:"fixture-request",purpose:"fixture request",action:"seed",source:"fixture_local"});
  expect(attempts).toBe(2);
  expect(conflicts).toBe(1);
  expect(ids[0]).toBe(ids[1]);
  expect(result).toMatchObject({name,purpose:"fixture request",updatedBy:"fixture-request"});
  expect(await aggregate(name)).toEqual([1,3]);
  expect(await store.describe(name)).toMatchObject({purpose:"fixture request",updatedBy:"fixture-request"});
  const [audit]=await root.query<[Array<{total:number}>]>(
    "SELECT count() AS total FROM platform_secret_event WHERE secret_name=$name AND actor_subject='fixture-request' GROUP ALL;",{name}).collect();
  expect(audit[0]?.total??0).toBe(1);
},30_000);

localTest("配置发布一致性：提交响应不可确认时不重放",async()=>{
  const name="fixture_config_receipt";
  let attempts=0;
  const lostReply=new PlatformSecretStore(fixtureKey,async()=>({
    async query(sql,params) {
      attempts++;
      await writer.query(sql,params).collect();
      throw new Error("synthetic configuration receipt unavailable");
    },
  }));
  await expect(lostReply.put(name,"example text only",{actor:"fixture-operator",purpose:"fixture example",action:"seed",source:"fixture_local"}))
    .rejects.toMatchObject({code:"secret-write-failed"});
  expect(attempts).toBe(1);
  expect(await aggregate(name)).toEqual([1,1]);
  expect(await store.describe(name)).toMatchObject({purpose:"fixture example",updatedBy:"fixture-operator"});
},30_000);

localTest("配置发布一致性：各已提交请求的真实结果",async()=>{
  const name="fixture_config_order";
  const other=new PlatformSecretStore(fixtureKey,async()=>competitor);
  let attempts=0;
  const first=new PlatformSecretStore(fixtureKey,async()=>({
    async query(sql,params) {
      attempts++;
      const result=await writer.query(sql,params).collect();
      expect(await aggregate(name)).toEqual([1,1]);
      expect(await store.describe(name)).toMatchObject({purpose:"fixture first",updatedBy:"fixture-first"});
      const second=await other.put(name,"example text B",{actor:"fixture-second",purpose:"fixture second",action:"seed",source:"fixture_local"});
      expect(second).toMatchObject({purpose:"fixture second",updatedBy:"fixture-second"});
      return result;
    },
  }));
  const earlier=await first.put(name,"example text A",{actor:"fixture-first",purpose:"fixture first",action:"seed",source:"fixture_local"});
  expect(attempts).toBe(1);
  expect(earlier).toMatchObject({purpose:"fixture first",updatedBy:"fixture-first"});
  expect(await aggregate(name)).toEqual([1,2]);
  expect(await store.describe(name)).toMatchObject({purpose:"fixture second",updatedBy:"fixture-second"});
},30_000);
