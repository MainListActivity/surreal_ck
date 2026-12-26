// One bounded real RPC/LIVE client. Its only transport is the owning fixture's loopback port.
import {createInterface} from "node:readline/promises";
const p = Number(process.argv[2]);
if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error("invalid owned port");
const ws = new WebSocket("ws://127.0.0.1:" + p + "/rpc", "json");
const readers = new Map(), notes = [], notify = new Set();
const timed = (promise) => new Promise((resolve,reject) => {
  const t = setTimeout(() => reject(new Error("fixture WS deadline")), 12000);
  promise.then(v => {clearTimeout(t);resolve(v);}, e => {clearTimeout(t);reject(e);});
});
let id = 0;
async function call(method, params) {
  const key = String(++id);
  const reply = new Promise(resolve => readers.set(key, resolve));
  ws.send(JSON.stringify({id:key, method, params}));
  const result = await timed(reply);
  if ("error" in result) throw new Error("fixture RPC " + method + " failed");
  return result.result;
}
async function query(sql) {
  const result = await call("query", [sql]);
  if (!Array.isArray(result) || !result.length || result.some(x=>x.status!=="OK"))
    throw new Error("fixture WS query rejected");
  return result.at(-1).result;
}
const emit = obj => console.log(JSON.stringify(obj));
ws.addEventListener("message", event => {
  const msg = JSON.parse(event.data);
  if (msg.id != null && readers.has(msg.id)) {readers.get(msg.id)(msg); readers.delete(msg.id);}
  else if (msg.result?.action) {notes.push(msg.result); for (const fn of notify) fn();}
});
try {
  await timed(new Promise((ok, no) => {ws.onopen=ok; ws.onerror=()=>no(new Error("fixture WS connect"));}));
  await call("signin", [{user:"root", pass:process.env.MIX_FIXTURE_PASSWORD}]);
  await call("use", ["mix", "data"]);
  const live = await query("LIVE SELECT * FROM mixsignal;");
  if (typeof live !== "string" || !live) throw new Error("missing LIVE id");
  emit({ready:true});
  const lines = createInterface({input:process.stdin});
  for await (const name of lines) {
    if (name === "close") {
      const closed = new Promise(resolve => ws.addEventListener("close", resolve, {once:true}));
      ws.close(); await timed(closed); emit({closed:true}); break;
    }
    if (name === "queue-next") {
      await query("CREATE mixsource:next SET label='next';"); emit({queued:"next"}); continue;
    }
    if (name === "read-data") {
      const rows=await query("SELECT id,value FROM mixrows ORDER BY id;");
      const schema=await query("INFO FOR TABLE mixrows;");
      emit({rows,schema}); continue;
    }
    if (name === "read-maint") {
      const rows = await query("SELECT VALUE label FROM mixdone ORDER BY label;");
      if (!Array.isArray(rows) || !rows.every(x => x === "held" || x === "next")) throw new Error("unexpected maintenance rows");
      emit({labels:rows}); continue;
    }
    if (!["before", "after", "hot"].includes(name)) throw new Error("unknown fixture operation");
    await query("CREATE mixsignal:" + name + " SET label='" + name + "';");
    const matches = () => notes.filter(n => n.id===live && n.action==="CREATE" && n.result?.label===name);
    if (!matches().length) await timed(new Promise(resolve=>{
      const f=()=>{if(matches().length){notify.delete(f);resolve();}}; notify.add(f); f();
    }));
    if (matches().length!==1) throw new Error("unexpected LIVE count");
    emit({observed:name});
  }
  lines.close();
} catch (error) {
  console.error(error.message); ws.close(); process.exitCode=1;
}
