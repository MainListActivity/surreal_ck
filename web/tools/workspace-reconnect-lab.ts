/**
 * Explicit loopback-only reliability drill. Never accepts a target URL.
 * SURREAL_BINARY=/path/to/company/fork bun --no-env-file run web/tools/workspace-reconnect-lab.ts
 */
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CborCodec, RecordId, Surreal } from "surrealdb";
import { createSurrealClient, createBrowserConn, isWorkspaceConnectionWriteLocked, type SurrealConn } from "../src/lib/surreal";
import { monitorWorkspaceWriteState } from "../src/lib/workspace-write-state";
import { openDataTableRuntime } from "../src/lib/data-table-runtime";

const binary = Bun.env.SURREAL_BINARY;
const cpus = Bun.env.LAB_DATABASE_CPUS;
const seed = Number(Bun.env.LAB_SEED ?? 0);
if (!Number.isSafeInteger(seed) || seed < 0) throw new Error("invalid local seed");
if (cpus && !/^\d+(?:,\d+)*$/.test(cpus)) throw new Error("invalid local CPU list");
const clkTck = cpus ? Number(Bun.spawnSync(["getconf", "CLK_TCK"]).stdout.toString().trim()) : 0;
if (cpus && !clkTck) throw new Error("cannot read CPU tick clock");
const certPath = Bun.env.LAB_TLS_CERT;
const keyPath = Bun.env.LAB_TLS_KEY;
if (Boolean(certPath) !== Boolean(keyPath)) throw new Error("lab certificate and key must be supplied together");
const tls = certPath && keyPath ? { cert: Bun.file(certPath), key: Bun.file(keyPath) } : undefined;
if (!binary) throw new Error("SURREAL_BINARY is required");
async function freePort() {
  const srv = Bun.serve({hostname:"127.0.0.1", port:0, fetch:()=>new Response(null)});
  const port = srv.port!;
  await srv.stop(true);
  return port;
}
const port = await freePort();
const password = crypto.randomUUID();
const upstream = `ws://127.0.0.1:${port}/rpc`;
const dataDir = await mkdtemp(join(tmpdir(), "sck-wss-lab-"));
const prefix = cpus ? ["taskset", "-c", cpus] : [];
const proc = Bun.spawn([...prefix, binary, "start", "--no-banner", "--log", "none", "--allow-all", "--deny-net", "--deny-guests", "--bind", `127.0.0.1:${port}`, "--user", "lab", "--pass", password, `rocksdb:${join(dataDir, "db")}`],
  {stdout:"inherit",stderr:"inherit"});
const root = new Surreal();
const namespace = "sck_recovery_lab", database = "isolated_reconnect";
const keys = await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"}, true, ["sign","verify"]);
const spki = Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString("base64");
const publicKey = `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----`;
const now = () => performance.now();
function b64(value: ArrayBuffer | string) { return Buffer.from(typeof value === "string" ? value : new Uint8Array(value)).toString("base64url"); }
async function ticket(i: number) {
  const header = b64(JSON.stringify({alg:"ES256",typ:"JWT"}));
  const data = b64(JSON.stringify({ns:namespace,db:database,sub:`lab-${i}`,ac:"admin",RL:["Owner"],exp:Math.floor(Date.now()/1000)+600}));
  const signature = await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},keys.privateKey, new TextEncoder().encode(`${header}.${data}`));
  return `${header}.${data}.${b64(signature)}`;
}
function deferred<T>() { return Promise.withResolvers<T>(); }
async function bounded<T>(promise: Promise<T>, ms = 15_000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_,reject) => { timer = setTimeout(() => reject(new Error("recovery deadline")),ms); })]); }
  finally { clearTimeout(timer); }
}
type Peer = {
  peer?: WebSocket;
  pending: (string | ArrayBufferView | ArrayBuffer)[];
  send(text: string | ArrayBufferView | ArrayBuffer): unknown;
  close(code?: number,reason?:string):void;
  terminate():void;
  blockReplies?: boolean;
};
async function measure(mode:"server-close"|"reset"|"refuse-2s"|"lost-ack"|"lost-batch", size:number) {
  const loseReply = mode === "lost-ack" || mode === "lost-batch";
  let refusedUntil = 0, cutAt = 0;
  const cpuSamples: number[] = [];
  const cpuTicks = () => {
    const stat = readFileSync(`/proc/${proc.pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return Number(fields[11]) + Number(fields[12]);
  };
  let cpuTimer: ReturnType<typeof setInterval> | undefined;
  const attempts: number[] = [];
  const accepted: number[] = [];
  const bySlot = new Map<string, number>();
  const logical: number[] = [];
  const writes = { edit: 0, create: 0, readbacks: 0 };
  const recoveryRpcs = { select: 0, live: 0, probeWrites: 0 };
  const selectAt: number[] = [];
  const liveAt: number[] = [];
  const peers = new Set<Peer>();
  const server = Bun.serve<{ state: Peer }>({hostname:"127.0.0.1",port:0,tls,fetch(req,srv) {
    if (cutAt) attempts.push(now()-cutAt);
    if (now() < refusedUntil) return new Response(null, { status: 503 });
    if (cutAt) {
      const at = now() - cutAt;
      accepted.push(at);
      bySlot.set(new URL(req.url).searchParams.get("labSlot") ?? "", at);
    }
    const state = { pending:[] } as unknown as Peer;
    const offered = req.headers.get("sec-websocket-protocol")?.split(",").map(p => p.trim());
    const protocol = offered?.includes("cbor") ? "cbor" : undefined;
    return srv.upgrade(req,{data:{state},headers:protocol ? {"Sec-WebSocket-Protocol":protocol}:undefined})
      ? undefined : new Response(null,{status:426});
  }, websocket:{
    open(ws) {
      const state = ws.data.state;
      state.send = (data) => ws.send(data);
      state.close = (code,reason) => ws.close(code,reason);
      state.terminate = () => ws.terminate();
      const peer = new WebSocket(upstream, "cbor");
      state.peer = peer;
      peer.binaryType = "arraybuffer";
      peers.add(state);
      peer.addEventListener("open", () => { for (const data of state.pending.splice(0)) peer.send(data); });
      peer.addEventListener("message", ({data}) => {
        if (!state.blockReplies) ws.send(data as string | ArrayBuffer);
      });
      peer.addEventListener("close", () => ws.close(1012));
      peer.addEventListener("error", () => ws.close(1012));
    },
    message(ws,data) {
      if ((loseReply || Bun.env.LAB_COUNT_RPC === "1") && typeof data !== "string") {
        const rpc = CborCodec.DEFAULT.decode<{ method?: string; params?: unknown[] }>(data);
        const sql = rpc.params?.[0];
        if (rpc.method === "create" || (typeof sql === "string" && sql.startsWith("CREATE "))) writes.create++;
        if (typeof sql === "string" && sql.startsWith("UPDATE ONLY $record")) writes.edit++;
        if (sql === "SELECT * FROM $records") writes.readbacks++;
        if (cutAt) {
          if (typeof sql === "string" && sql.startsWith("SELECT ")) {
            recoveryRpcs.select++;
            selectAt.push(now() - cutAt);
          }
          if (rpc.method === "live" || (typeof sql === "string" && sql.startsWith("LIVE SELECT"))) {
            recoveryRpcs.live++;
            liveAt.push(now() - cutAt);
          }
          if (typeof sql === "string" && sql.startsWith("UPSERT type::record('lab_write'")) recoveryRpcs.probeWrites++;
        }
      }
      const {peer,pending} = ws.data.state;
      if (peer?.readyState === WebSocket.OPEN) peer.send(data);
      else pending.push(data);
    },
    close(ws) {
      const state=ws.data.state;
      peers.delete(state);
      state.peer?.close();
    }
  }});
  // Explicit TCP RST in the reset case; a lost WebSocket close frame alone
  // is not proof that the transport was reset.
  const tcpPairs = new Map<import("node:net").Socket, import("node:net").Socket>();
  const tcp = createServer((downstream) => {
    const bridge = connect({ host: "127.0.0.1", port: server.port });
    tcpPairs.set(downstream, bridge);
    downstream.on("error", () => bridge.destroy());
    bridge.on("error", () => downstream.destroy());
    downstream.once("close", () => { tcpPairs.delete(downstream); bridge.destroy(); });
    downstream.pipe(bridge).pipe(downstream);
  });
  if (mode === "reset") await new Promise<void>(resolve => tcp.listen(0, "127.0.0.1", resolve));
  const addr = tcp.address();
  const target = addr && typeof addr === "object" ? addr.port : server.port;
  const rows: { client:ReturnType<typeof createSurrealClient>; conn:SurrealConn; snapshotMs:number; liveMs:number;
    readyMs:number; readMs:number; writeMs:number; cutMs:number; dialMs:number; upgradeMs:number; connectedMs:number; authMs:number; monitor:ReturnType<typeof monitorWorkspaceWriteState> }[] = [];
  const finishes: Promise<unknown>[] = [];
  let writerUpdated = false, finished = false;
  try {
    await Promise.all(Array.from({length:size}, async (_,i) => {
      const transport = {dialMs:0,upgradeMs:0,connectedMs:0,authMs:0};
      let state = (seed ^ Math.imul(i + 1, 0x9e3779b9)) >>> 0;
      const environment = seed ? {
        now: Date.now,
        random() {
          state ^= state << 13;
          state ^= state >>> 17;
          state ^= state << 5;
          return (state >>> 0) / 0x100000000;
        },
        schedule(callback: () => void, delay: number) {
          const timer = setTimeout(callback, delay);
          return () => clearTimeout(timer);
        },
      } : undefined;
      const client=createSurrealClient({environment, factory:()=> {
        const raw = createBrowserConn(new Surreal() as never);
        const connect=raw.connect.bind(raw), authenticate=raw.authenticate.bind(raw);
        raw.connect=async (url,options)=> {
          if (cutAt) {
            transport.dialMs=now()-cutAt;
            logical.push(transport.dialMs);
          }
          const v=await connect(url,options);
          if (cutAt) {
            transport.upgradeMs = bySlot.get(String(i)) ?? 0;
            transport.connectedMs=now()-cutAt;
          }
          return v;
        };
        raw.authenticate=async (token)=> {
          const v=await authenticate(token);
          if(cutAt) transport.authMs=now()-cutAt;
          return v;
        };
        return raw;
      }});
      const conn = await client.connectSurreal({url:`${tls ? "wss" : "ws"}://127.0.0.1:${target}/rpc?labSlot=${i}`,namespace,dbName:database,rawToken:await ticket(i)});
      const done = deferred<void>(), readback=deferred<void>(), writeback=deferred<void>();
      const row={client,conn,snapshotMs:0,liveMs:0,readyMs:0,readMs:0,writeMs:0,cutMs:0,
        dialMs:0,upgradeMs:0,connectedMs:0,authMs:0,monitor:null! as ReturnType<typeof monitorWorkspaceWriteState>};
      rows.push(row);
      conn.subscribe("reconnecting",()=>{row.cutMs=now()-cutAt;});
      row.monitor=monitorWorkspaceWriteState(conn,status=>{
        if (status !== "writable" || !cutAt || row.readyMs || loseReply) return;
        Object.assign(row, transport);
        row.readyMs=now()-cutAt;
        void (async()=>{
          const [read]=await conn.query<{marker?:number}>("SELECT marker FROM lab_event:gap;");
          if (!read || read.marker!==1) throw new Error("gap read missing");
          row.readMs=now()-cutAt;
          readback.resolve();
          const [written]=await conn.query<{value?:number}>("UPSERT type::record('lab_write',$id) SET value=1",{id:`slot-${i}`});
          if(!written || written.value!==1) throw new Error("write readback missing");
          row.writeMs=now()-cutAt;
          writeback.resolve();
        })().catch(error=>{readback.reject(error);writeback.reject(error);});
      });
      await row.monitor.ready;
      await conn.liveTable("lab_event", msg=>{
        if (cutAt && writerUpdated && msg.value.marker===2 && !row.liveMs) {row.liveMs=now()-cutAt;done.resolve();}
      }, {onSubscribed(resumed) {
        if (loseReply || !resumed || row.snapshotMs) return;
        void conn.query<{marker?:number}>("SELECT marker FROM lab_event:gap;").then(([found])=>{
          if(found?.marker!==1) throw new Error("gap snapshot missing");
          row.snapshotMs=now()-cutAt;
        }).catch(done.reject);
      }});
      finishes.push(Promise.all([done.promise,readback.promise,writeback.promise]));
    }));
    if (loseReply) {
      const ids = Array.from({length: 12}, (_, i) => `batch${i}`);
      if (mode === "lost-batch") {
        for (const id of ids) await root.upsert(new RecordId("ent_lab", id)).merge({ name: "before batch" });
      }
      const conn = rows[0]!.conn;
      const runtime = await bounded(openDataTableRuntime({
        conn, workbookId: "workbook:lab", dataTableId: "sheet:lab", query: {},
      }), 4_000);
      if (Bun.env.LAB_VERBOSE === "1") console.info("local grid ready");
      async function cutAfterCommit<T>(submit: () => Promise<T>, readObserved: () => Promise<boolean>) {
        const peer = [...peers][0];
        if (!peer) throw new Error("local socket missing");
        peer.blockReplies = true;
        const result = submit();
        let preempted = false;
        void result.then(() => { preempted = true; }, () => { preempted = true; });
        try {
          const deadline = now() + 2_000;
          while (!await readObserved()) {
            if (preempted) throw new Error("local write completed before transport fault");
            if (now() > deadline) throw new Error("local DB did not commit before cutting reply");
            await Bun.sleep(5);
          }
          if (Bun.env.LAB_VERBOSE === "1") console.info("root observed commit before socket close");
        } finally {
          peer.close(1012, "isolated response loss");
        }
        return bounded(result);
      }
      try {
        if (mode === "lost-batch") {
          const batch = await cutAfterCommit(
            () => runtime.updateRecords(ids.map(id => ({ id: `ent_lab:${id}`, values: { name: "committed-batch" } }))),
            async () => {
              const [found] = await root.query<[Array<{ name?: string }>]>("SELECT name FROM ent_lab WHERE name = 'committed-batch';").collect();
              return found.length === ids.length;
            },
          );
          if (!batch.ok || !batch.reconciled || batch.value.length !== ids.length ||
              writes.edit !== ids.length || writes.readbacks !== 1) throw new Error(`unexpected batch evidence: ${JSON.stringify(writes)}`);
          console.log(JSON.stringify({ mode, confirmedRows: batch.value.length, outboundWrites: writes }));
          return;
        }
        const edit = await cutAfterCommit(
          () => runtime.updateRecords([{ id: "ent_lab:r1", values: { name: "lost-ack-edit" } }]),
          async () => {
            const [rows] = await root.query<[Array<{ name?: string }>]>("SELECT name FROM ent_lab:r1;").collect();
            return rows[0]?.name === "lost-ack-edit";
          },
        );
        if (!edit.ok || !edit.reconciled) throw new Error("local edit readback did not confirm");
        // Wait for write-state LIVE to reopen the gate before the distinct form case.
        const deadline = now() + 6_000;
        while (isWorkspaceConnectionWriteLocked(conn)) {
          if (now() > deadline) throw new Error("local write-state lookup failed");
          await Bun.sleep(20);
        }
        const create = await cutAfterCommit(
          () => runtime.promoteDraft({ name: "lost-ack-create" }),
          async () => {
            const [found] = await root.query<[Array<{ name?: string }>]>("SELECT name FROM ent_lab WHERE name = 'lost-ack-create';").collect();
            return found.length === 1;
          },
        );
        const [found] = await root.query<[Array<{ name?: string }>]>("SELECT name FROM ent_lab WHERE name = 'lost-ack-create';").collect();
        if (create.status !== "promoted" || !create.reconciled || found.length !== 1) throw new Error("local form readback did not confirm exactly one record");
        if (writes.edit !== 1 || writes.create !== 1 || writes.readbacks !== 2) throw new Error(`unexpected local write counts: ${JSON.stringify(writes)}`);
        console.log(JSON.stringify({ mode, edit: "reconciled", create: "reconciled", createdRows: found.length, outboundWrites: writes }));
      } finally {
        await bounded(runtime.close(), 1_000).catch(() => {});
      }
      return;
    }
    await root.query("DELETE lab_event:new; UPSERT lab_event:gap SET marker=0;").collect();
    // Reset or temporary refusal affect this loopback proxy and nothing else.
    cutAt=now();
    if (cpus) {
      let last = { at: cutAt, ticks: cpuTicks() };
      cpuTimer = setInterval(() => {
        const current = { at: now(), ticks: cpuTicks() };
        cpuSamples.push(Math.max(0, (current.ticks - last.ticks) * 100_000 / (clkTck * (current.at - last.at))));
        last = current;
      }, 100);
    }
    if(mode==="refuse-2s") refusedUntil=cutAt+2_000;
    if (mode === "reset") {
      for (const socket of tcpPairs.keys()) socket.resetAndDestroy();
    } else {
      for (const peer of [...peers]) peer.close(1012, "isolated restart");
    }
    await root.query("UPSERT lab_event:gap SET marker=1;").collect();
    const readyPromise = (async()=>{
      while(!finished && !rows.every(row=>row.snapshotMs>0)) await Bun.sleep(4);
      if (finished) return;
      writerUpdated=true;
      await root.query("UPSERT lab_event:new SET marker=2;").collect();
    })();
    // No extra database probes on failed sockets: measure reads when the write gate has reopened.
    await bounded(Promise.all([...finishes,readyPromise]));
    const value=(key: "cutMs"|"dialMs"|"upgradeMs"|"connectedMs"|"authMs"|"readyMs"|"readMs"|"writeMs"|"snapshotMs"|"liveMs")=>{
      const values=rows.map(r=>r[key]).sort((a,b)=>a-b);
      const at=(fraction:number)=>Math.round(values[Math.ceil(values.length*fraction)-1]);
      return {min:at(1 / values.length),median:at(0.5),p95:at(0.95),max:at(1)};
    };
    const peak=(times: number[], span: number) => Math.max(0, ...times.map(start => times.filter(t => t >= start && t < start + span).length));
    const sortedCpu = cpuSamples.toSorted((a, b) => a - b);
    const db = cpus ? {
      cores: cpus.split(",").length,
      peakCPUOneCorePct: Math.round(sortedCpu.at(-1) ?? 0),
      p95CPUOneCorePct: Math.round(sortedCpu[Math.ceil(0.95 * sortedCpu.length) - 1] ?? 0),
    } : undefined;
    console.log(JSON.stringify({mode,size,db,peak100ms:peak(attempts,100),peak1s:peak(attempts,1000),
      acceptedPeak100ms:peak(accepted,100), acceptedPeak1s:peak(accepted,1000), dials:attempts.length, accepted:accepted.length,
      ...(Bun.env.LAB_COUNT_RPC === "1" ? { readbackQueries: writes.readbacks, recoveryRpcs,
        selectPeak100ms: peak(selectAt, 100), livePeak100ms: peak(liveAt, 100), seed } : {}),
      logicalDials:logical.length, logicalPeak100ms:peak(logical,100), logicalPeak1s:peak(logical,1000),...Object.fromEntries((["cutMs","dialMs","upgradeMs","connectedMs","authMs","readyMs","readMs","writeMs","snapshotMs","liveMs"] as const).map(key=>[key,value(key)]))}));
  } finally {
    finished = true;
    clearInterval(cpuTimer);
    tcp.close();
    for (const [downstream, bridge] of tcpPairs) { downstream.destroy(); bridge.destroy(); }
    for (const peer of [...peers]) { peer.terminate(); peer.peer?.close(); }
    for(const row of rows) row.monitor.stop();
    await Promise.all(rows.map(row=>row.client.closeSurreal()));
    await bounded(server.stop(true), 1_000).catch(() => {});
  }
}

try {
  const stopAt = now()+6_000;
  while(true) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* start */ }
    if(now()>stopAt) throw new Error("local database did not start");
    await Bun.sleep(40);
  }
  await root.connect(upstream,{reconnect:false});
  await root.signin({username:"lab",password});
  await root.query(`DEFINE NAMESPACE ${namespace}; USE NS ${namespace}; DEFINE DATABASE ${database};`).collect();
  await root.use({namespace,database});
  await root.query(await Bun.file(new URL("../../shared/sql/workspace-template/009-fn-current-user.surql", import.meta.url)).text()).collect();
  await root.query(`DEFINE ACCESS admin ON DATABASE TYPE JWT ALGORITHM ES256 KEY ${JSON.stringify(publicKey)};
DEFINE TABLE workspace_write_state SCHEMALESS; UPSERT workspace_write_state:current SET hosted=false;
DEFINE TABLE lab_event SCHEMALESS; DEFINE TABLE lab_write SCHEMALESS;
DEFINE TABLE ent_lab SCHEMALESS; DEFINE TABLE sheet SCHEMALESS; DEFINE TABLE workbook SCHEMALESS; DEFINE TABLE user SCHEMALESS;
UPSERT user:lab SET subject="lab-0", display_name="Recovery QA";
UPSERT workbook:lab SET name="Synthetic reconnect fixture";
UPSERT sheet:lab SET workbook=workbook:lab, label="Synthetic lab", table_name="ent_lab", column_defs=[{key:"name",label:"Name",field_type:"text",required:true}];
UPSERT ent_lab:r1 SET name="initial";`).collect();
  const modes = ["server-close", "reset", "refuse-2s"] as const;
  const requested = Bun.env.LAB_MODE;
  const selected = requested === "lost-ack" || requested === "lost-batch" ? requested : modes.find(mode => mode === requested);
  if (Bun.env.LAB_MODE && !selected) throw new Error("invalid local lab mode");
  if (selected) {
    const count = Number(Bun.env.LAB_CLIENTS ?? 1);
    if ((count !== 1 && count !== 100) || ((selected === "lost-ack" || selected === "lost-batch") && count !== 1)) throw new Error("invalid lab client count");
    await measure(selected, count);
  } else {
    for (const mode of modes) await measure(mode, 1);
    for (const mode of modes) await measure(mode, 100);
  }
} finally {
  await bounded(root.close(), 1_000).catch(() => {});
  proc.kill();
  try { await bounded(proc.exited, 2_000); }
  catch { proc.kill("SIGKILL"); await proc.exited; }
  await rm(dataDir, { recursive: true, force: true });
}
