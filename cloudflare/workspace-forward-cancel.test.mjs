// 仅 loopback：真实 workerd，流式 POST 客户端在上游已收到首块、尚未收到完整体时断开。
// 模拟 D1 写入接收器在断开后才给许可；SQLite 落表和限频负例另见 edge-proxy.metrics.test。
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export async function forwardCancelFixture({ dir, root, capnp, spawn, waitReady, compatDate }) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const wait = async (f, label) => { for (let i=0;i<100;i++) { if (f()) return; await sleep(30); } throw Error(label); };
  const reg = new Set(); let permit, seenBodyChunk=false, receivedComplete=false;
  const backend=createServer((req,res)=>{
    if(req.url==="/limit") { permit=res; return; }
    if(req.url?.startsWith("/count/")) { reg.add(req.url.slice(7)); res.end(); return; }
    req.on("data",()=>{seenBodyChunk=true;}); req.on("end",()=>{receivedComplete=true;}); req.on("error",()=>{});
    // 这里不终止也不返回上游响应头
  });
  await new Promise(r=>backend.listen(0,"127.0.0.1",r));
  const base="http://127.0.0.1:"+backend.address().port, ws="127.0.0.1";
  const tmp=createServer(); await new Promise(r=>tmp.listen(0,ws,r)); const port=tmp.address().port; await new Promise(r=>tmp.close(r));
  let child, client;
  try {
    // 独立的测试适配器 import 原样打包的 edge；无任何公网入口。
    writeFileSync(join(dir,"sample-fixture.js"), `import edge from "./edge-proxy.js";
export default { async fetch(req, _, ctx) {
  if (new URL(req.url).pathname === "/") return new Response("ready");
  const base=${JSON.stringify(base)}; Date.now=()=>Date.UTC(2026,11,18,1); Math.random=()=>0;
  const db = {
    prepare: () => ({ bind: (_minute, _route, stage) => ({ run: () => fetch(base+"/count/"+stage) }) }),
    batch: () => Promise.resolve(),
  };
  const limit = { async limit() { await fetch(base+"/limit"); return {success:true}; } };
  return edge.fetch(new Request("https://l.maplayer.top/api/session/startup-workspace", req),
    { ORIGIN_BASE_URL:base, EDGE_PROXY_SECRET:"fixture", PUBLIC_ENTRY_LIMIT:limit, RUM_D1:db }, ctx);
} };`);
    const svc=`( name="sample", worker=( modules=[
      ( name="sample-fixture.js", esModule=embed "sample-fixture.js" ),
      ( name="edge-proxy.js", esModule=embed "edge-proxy.js" )], compatibilityDate="${compatDate}" )),`;
    const conf=capnp([svc],[`(name="http",address="127.0.0.1:${port}",http=(),service="sample")`]);
    const file=join(dir,"cancel.capnp");writeFileSync(file,conf);
    child=spawn(join(root,"node_modules/.bin/workerd"),["serve",file],{cwd:dir,stdio:["ignore","ignore","pipe"]});
    let err=""; child.stderr.on("data",d=>{err+=d;});
    try {await waitReady(port);} catch {throw Error("fixture startup "+err.slice(-350));}
    client=request({host:ws,port,path:"/exercise",method:"POST",headers:{"content-type":"text/plain"}});
    client.on("error",()=>{});client.write("synthetic-partial"); // 故意不调用 end()
    await wait(()=>seenBodyChunk&&permit,"upstream did not receive first chunk");
    assert.equal(receivedComplete,false);assert.equal(reg.size,0);
    const closed=new Promise(r=>client.once("close",r));client.destroy();await closed;
    permit.end("ok"); // 在断开后才允许两个 waitUntil 写完成
    await wait(()=>reg.has("entered")&&reg.has("upstream_fetch_called"),"early stages lost");
    assert.equal(reg.has("upstream_headers"),false); // 代码不把 fetch 调用等同收齐 POST
  } finally {client?.destroy();permit?.end();child?.kill("SIGKILL");backend.closeAllConnections();await new Promise(r=>backend.close(r));}
}
