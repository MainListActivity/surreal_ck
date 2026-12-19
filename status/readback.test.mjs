import assert from "node:assert/strict";
import test from "node:test";
import { hash, verify, hosts } from "./readback.mjs";
const current = "发布演练 / Publishing drill";
const asset = {path:"/",bytes:Buffer.byteLength(current),sha:hash(current),type:"text/html"};
const css = {path:"/style.css",bytes:1,sha:hash("x"),type:"text/css"};
const get = (body,type) => new Response(body,{headers:{"Content-Type":type}});
const check = (fetchImpl, attempts=1) => verify({expectedAssets:[asset,css],fetchImpl,attempts,report(){},delay:async()=>{}});
test("同时核对固定双域与本地产物，使用无凭据和不跟跳转的请求",async()=>{
  const seen = [];
  const rows = await check(async (url,init)=>{
    assert.equal(init.redirect,"manual"); assert.equal(init.cache,"no-store");
    assert.equal(Object.keys(init.headers).some(k=>k.toLowerCase()==="authorization"),false);
    seen.push(url);
    return url.endsWith(".css") ? get("x","text/css") : get(current,"text/html; charset=utf-8");
  });
  assert.equal(rows.length,4);
  for (const h of hosts) for (const p of ["/","/style.css"]) assert.ok(seen.includes("https://"+h+p));
});
test("相同旧页面、单域不一致、错误 CSS、跳转、200 带 Location、错误类型均不能通过",async()=>{
  const validCss = getBody => url => url.endsWith(".css") ? get("x","text/css") : getBody(url);
  for (const f of [
    validCss(()=>get("旧","text/html")),
    validCss(url=>get(url.includes("pages.dev")?current:"旧","text/html")),
    url=>url.endsWith(".css")?get("y","text/css"):get(current,"text/html"),
    ()=>new Response(null,{status:302,headers:{Location:"/"}}),
    ()=>new Response(current,{headers:{"Content-Type":"text/html",Location:"/"}}),
    ()=>get(current,"text/plain")
  ]) await assert.rejects(check(async url=>f(url)));
});
test("一次旧边缘读回后两域同轮完整才通过；传输失败有上限",async()=>{
  let i=0;
  const rows=await check(async url=>{
    if(url.endsWith(".css")) return get("x","text/css");
    return get(i++===1?"旧":current,"text/html");
  },2);
  assert.equal(rows.length,4); assert.equal(i,4);
  let errors=0;
  await assert.rejects(check(async()=>{errors++;throw Error("network")},2));
  assert.equal(errors,8);
});
