// A bounded diagnostic of the normal anonymous login view. No signed-in data, POST, or raw request logs.
import { chromium } from '@playwright/test';

const origin="https://l.maplayer.top";
const issuer="https://o.maplayer.top";
const auth="https://auth.maplayer.top";
const allowed=new Set([origin,issuer,auth]);
const CAP=170;
const sha=/^[a-f0-9]{40}$/u;
let attempts=0, stop=null;
const plan=[
  ["weak",400,50000,50000,8000],
  ["4g",80,1250000,250000,35000],
  ["weak",400,50000,50000,8000],
  ["4g",80,1250000,250000,8000],
  ["weak",400,50000,50000,0]
];
const rounded=n=>Math.round(n);
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const record=x=>console.log(JSON.stringify(x));
const stamp=()=>new Date().toISOString();
const span=(a,b)=>a>=0&&b>=a?rounded(b-a):null;
const med=a=>{const s=a.slice().sort((x,y)=>x-y); if(!s.length)return null;const i=Math.floor(s.length/2);return s.length%2?s[i]:rounded((s[i-1]+s[i])/2)};
function label(raw){
  const u=new URL(raw);
  if(u.origin===origin)return u.pathname==="/"?"app":"app_asset";
  if(u.origin===issuer)return u.pathname.endsWith("/authorize")?"issuer_authorize":"issuer_asset";
  if(u.origin===auth){
    if(u.pathname.endsWith("/authorize"))return "browser_authorize";
    if(u.pathname.endsWith("/challenge-info"))return "challenge_info";
    if(u.pathname==="/login/ck")return "tenant_page";
    return "auth_asset";
  }
  return "other";
}
const find=(headers,key)=>Object.entries(headers).find(([k])=>k.toLowerCase()===key)?.[1]??"";
const names=new Set(["app","issuer_authorize","browser_authorize","tenant_page","challenge_info"]);
function resp(r, at) {
  const route=label(r.url);if(!names.has(route))return null;
  const t=r.timing??{};
  const suffix=String(find(r.headers??{},"cf-ray")).match(/-([A-Z]{3})$/u)?.[1]??null;
  return {
    route, status:r.status, at_ms:at, pop:suffix,
    proto:["h2","h3","http/1.1"].includes(r.protocol)?r.protocol:"other",
    reused:r.connectionReused===true,
    dns_ms:span(t.dnsStart,t.dnsEnd),tcp_ms:span(t.connectStart,t.sslStart>=t.connectStart?t.sslStart:t.connectEnd),
    tls_ms:span(t.sslStart,t.sslEnd),sent_to_header_ms:span(t.sendEnd,t.receiveHeadersStart>=0?t.receiveHeadersStart:t.receiveHeadersEnd),
    no_store:/no-store/i.test(String(find(r.headers??{},"cache-control"))),
    private_timing_header:/cfg\.platform-d1|wait\.tenant|io\.session|auth_login_timing/i.test(String(find(r.headers??{},"server-timing")))
  };
}
const quotaStop=status=>{
  if(status===429)stop??="rate_limited";
  if(status===401||status===403)stop??="unexpected_auth_restriction";
  if(status>=500)stop??="5xx_or_quota";
};
async function appVersion(){
  if(attempts>=CAP||stop)return null;
  attempts++;
  try {
    const r=await fetch(origin+"/runtime-version.json",{redirect:"manual",cache:"no-store",signal:AbortSignal.timeout(12000)});
    quotaStop(r.status);
    if(!r.ok)return null;
    const d=await r.json();return sha.test(d.sha??"")?d.sha:null;
  } catch{return null;}
}
async function one(browser,n,[profile,latency,downloadThroughput,uploadThroughput,pause]){
  const context=await browser.newContext({viewport:{width:1440,height:900},locale:"zh-CN",serviceWorkers:"block"});
  let stage="setup", tick=performance.now(), utc=stamp(), error=null, count0=attempts;
  const docs=[],waiting=new Map(),assetErrors=[],assetSlow=[];let seen=0,visible=null,pop=null;
  const t=()=>rounded(performance.now()-tick);
  try{
    const page=await context.newPage();
    const cdp=await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions",{offline:false,latency,downloadThroughput,uploadThroughput});
    // Count every network attempt, including redirected documents and subresources.
    // A 429, 5xx, unexpected origin, non-GET, or spent cap prevents further requests.
    await cdp.send("Fetch.enable",{patterns:[{urlPattern:"*",requestStage:"Request"}]});
    let halt;
    const blocked=new Promise(resolve=>{halt=resolve;});
    const guard=async promise=>Promise.race([promise,blocked.then(()=>{throw Error("guard");})]);
    cdp.on("Fetch.requestPaused", e=>{
      const u=new URL(e.request.url);
      if(u.protocol==="http:"||u.protocol==="https:"){
        if(!allowed.has(u.origin)||e.request.method!=="GET"){stop??="outside_probe_boundary";}
        if(attempts>=CAP)stop??="request_cap";
        if(stop){
          halt();
          void cdp.send("Fetch.failRequest",{requestId:e.requestId,errorReason:"Aborted"}).catch(()=>{});
          return;
        }
        attempts++;
      }
      void cdp.send("Fetch.continueRequest",{requestId:e.requestId}).catch(()=>{});
    });
    page.on("websocket",()=>{stop??="outside_probe_boundary";halt();});
    cdp.on("Network.requestWillBeSent",e=>{
      const route=label(e.request.url);
      if(e.redirectResponse){
        const details=resp(e.redirectResponse,t());
        if(details)docs.push({...details,kind:"response"});
        quotaStop(e.redirectResponse.status);
      }
      const type=["Script","Stylesheet","Fetch","XHR","Document","Font"].includes(e.type)?e.type:"other";
      waiting.set(e.requestId,{route,type,start_ms:t()});
      if(names.has(route))docs.push({kind:"start",route,at_ms:t()});
      if(route==="challenge_info")seen++;
      if(stop)halt();
    });
    cdp.on("Network.responseReceived",e=>{
      quotaStop(e.response.status);if(stop)halt();
      const details=resp(e.response,t());
      if(details){
        if(details.route==="app")pop=details.pop;
        docs.push({...details,kind:"response"});
      }
    });
    cdp.on("Network.loadingFinished",e=>{
      const q=waiting.get(e.requestId);waiting.delete(e.requestId);
      if(!q||names.has(q.route))return;
      const ms=t()-q.start_ms;
      if(ms>1500&&assetSlow.length<40)assetSlow.push({route:q.route,type:q.type,ms});
    });
    cdp.on("Network.loadingFailed",e=>{
      const q=waiting.get(e.requestId);waiting.delete(e.requestId);if(!q||assetErrors.length>=12)return;
      const category=/TIME.*OUT/u.test(e.errorText)?"timeout":/CONNECTION/u.test(e.errorText)?"connection":/ABORTED/u.test(e.errorText)?"aborted":"other";
      assetErrors.push({...q,category,end_ms:t()});
    });
    stage="app_document";tick=performance.now();utc=stamp();
    const entry=await guard(page.goto(origin+"/",{waitUntil:"commit",timeout:30000}));
    if(!entry?.ok())throw Error("entry");
    stage="auth_navigation";await guard(page.waitForURL(u=>u.origin===auth&&u.pathname==="/login/ck",{waitUntil:"commit",timeout:30000}));
    stage="first_input";await guard(page.locator("input[type=email]:visible,input[autocomplete=username]:visible,input[type=password]:visible").first().waitFor({state:"visible",timeout:15000}));
    visible=t();stage="policy_shape";
    // Let the DevTools stream deliver already completed events; visible time above does not include this.
    await guard(wait(150));
    if(seen!==1||docs.filter(d=>d.kind==="response").length<5)throw Error("policy");
    const secure=docs.filter(d=>d.kind==="response"&&["issuer_authorize","browser_authorize","challenge_info"].includes(d.route));
    if(secure.length!==3||secure.some(d=>!d.no_store||d.private_timing_header))throw Error("no-store");
  }catch {error={stage,stop:stop??null};}
  const pending=[...waiting.values()].slice(0,12);
  await context.close();
  const item={type:"sample",n,profile,utc,visible_ms:error?null:visible,pop,attempts:attempts-count0,docs,challenge_reads:seen,
    error,pending,asset_slow:assetSlow.sort((a,b)=>b.ms-a.ms).slice(0,3),asset_errors:assetErrors};
  record(item);return {item,pause};
}
try{
  if(["HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","http_proxy","https_proxy","all_proxy"].some(k=>process.env[k]))throw Error("proxy");
  const release=await appVersion();if(!release)throw Error("preflight");
  record({type:"window_start",release,utc:stamp(),cap:CAP});
  const browser=await chromium.launch({args:["--no-proxy-server"]});
  const samples=[];
  try{
    for(let i=0;i<plan.length&&!stop;i++){
      const {item,pause}=await one(browser,i+1,plan[i]);
      samples.push(item);
      if(!stop&&pause)await wait(pause);
    }
  }finally{await browser.close();}
  const after=await appVersion();
  record({type:"window_finish",utc:stamp(),release_consistent:after===release,attempts,stop,
    profiles:["weak","4g"].map(profile=>{
      const rows=samples.filter(s=>s.profile===profile);
      const successful=rows.filter(s=>s.visible_ms!==null);
      return {profile,planned:plan.filter(p=>p[0]===profile).length,completed:successful.length,failed:rows.length-successful.length,
        visible_median_ms:med(successful.map(s=>s.visible_ms))};
    })
  });
  if(samples.length!==plan.length||samples.some(s=>s.visible_ms===null)||stop||after!==release)process.exitCode=1;
}catch {record({type:"preflight_or_runner_stopped",utc:stamp(),attempts,stop});process.exitCode=1;}
