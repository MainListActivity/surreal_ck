// A bounded diagnostic of the normal anonymous login view. No signed-in data, POST, or raw request logs.
import { chromium } from '@playwright/test';

const origin="https://l.maplayer.top";
const issuer="https://o.maplayer.top";
const auth="https://auth.maplayer.top";
const allowed=new Set([origin,issuer,auth]);
const CAP=180;
const PREVIOUS=19;
const RESERVE_PER_CONTEXT=2;
const PRIOR_RELEASE="1e659e7fa3722844383dad88227b298076c1a58a";
const sha=/^[a-f0-9]{40}$/u;
const telemetryOrigin="https://static.cloudflareinsights.com";
const optionalBeacon=u=>u.origin===telemetryOrigin&&/^\/beacon\.min\.js(?:\/[\w-]+)?$/u.test(u.pathname);
let attempts=PREVIOUS, reserve=RESERVE_PER_CONTEXT, stop=null;
const atCap=()=>attempts+reserve>=CAP;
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
  if(optionalBeacon(u))return "optional_analytics";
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
  if(atCap()||stop)return null;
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
  const docs=[],waiting=new Map(),assetErrors=[],assetSlow=[];
  let seen=0,visible=null,pop=null,analyticsDropped=0,appHtmlHandled=false,appModule=null;
  let resolveBeacon;
  const confirmedBeacons=new Promise(resolve=>{resolveBeacon=resolve;});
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
    cdp.on("Fetch.requestPaused", async e=>{
      const u=new URL(e.request.url);
      const deny=reason=>cdp.send("Fetch.failRequest",{requestId:e.requestId,errorReason:reason}).catch(()=>{});
      if(u.protocol==="http:"||u.protocol==="https:"){
        // Do not send external telemetry or any other external/unsupported
        // operation. Only the documented optional beacon can be ignored, and
        // only if its exact GET Script src is verified in this document.
        if(!stop&&e.request.method==="GET"&&e.resourceType==="Script"&&optionalBeacon(u)){
          const verified=await Promise.race([confirmedBeacons,wait(3000).then(()=>new Set())]);
          if(!stop&&verified.has(u.href)){
            analyticsDropped++;
            await deny("BlockedByClient");
            return;
          }
          stop??="unverified_external_script";
        }
        if(!allowed.has(u.origin)||e.request.method!=="GET"){
          stop??=e.request.method!=="GET"?"unexpected_non_get":u.hostname==="challenges.cloudflare.com"?"unexpected_challenge":"unknown_origin";
        }
        if(atCap())stop??="request_cap";
        if(stop){halt();await deny("Aborted");return;}
        attempts++;
      }
      await cdp.send("Fetch.continueRequest",{requestId:e.requestId}).catch(()=>{});
    });
    page.on("websocket",()=>{stop??="unexpected_websocket";halt();});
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
      if(q?.route==="app"&&q.type==="Document"&&!appHtmlHandled){
        appHtmlHandled=true;
        void cdp.send("Network.getResponseBody",{requestId:e.requestId}).then(value=>{
          const body=value.base64Encoded?Buffer.from(value.body,"base64").toString("utf8"):value.body;
          const urls=new Set();
          for(const tag of body.matchAll(/<script\b[^>]*>/giu)){
            const source=/(?:^|\s)src\s*=\s*(['"])([^'"]+)\1/iu.exec(tag[0])?.[2];
            if(!source)continue;
            const u=new URL(source,origin);
            if(/\bdata-cf-beacon\s*=/iu.test(tag[0])&&optionalBeacon(u))urls.add(u.href);
            if(u.origin===origin&&/^\/assets\/(?:main|index)-[\w-]+\.js$/u.test(u.pathname))appModule=u.pathname;
          }
          resolveBeacon(urls);
        }).catch(()=>resolveBeacon(new Set()));
      }
      if(!q||names.has(q.route))return;
      const ms=t()-q.start_ms;
      if(ms>1500&&assetSlow.length<40)assetSlow.push({route:q.route,type:q.type,ms});
    });
    cdp.on("Network.loadingFailed",e=>{
      const q=waiting.get(e.requestId);waiting.delete(e.requestId);if(!q||q.route==="optional_analytics"||assetErrors.length>=12)return;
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
    error,observed_input_ms:visible,pending,analytics_dropped:analyticsDropped,asset_slow:assetSlow.sort((a,b)=>b.ms-a.ms).slice(0,3),asset_errors:assetErrors};
  record(item);return {item,pause,appModule};
}
try{
  if(["HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","http_proxy","https_proxy","all_proxy"].some(k=>process.env[k]))throw Error("proxy");
  if(atCap())throw Error("preflight");
  record({type:"window_start",prior_release:PRIOR_RELEASE,utc:stamp(),prior_attempts:PREVIOUS,initial_reserve:reserve,cap:CAP,
    probe:"verify_optional_web_analytics_from_the_actual_page"});
  let appModule=null, appModuleStable=true;
  const browser=await chromium.launch({args:["--no-proxy-server"]});
  const samples=[];
  try{
    for(let i=0;i<plan.length&&!stop;i++){
      // Non-page requests can race cancellation (seen as one extra GET in a
      // loopback negative). Charge two safety slots per new page to this cap.
      reserve+=RESERVE_PER_CONTEXT;
      if(atCap()){stop="request_cap";break;}
      const {item,pause,appModule:module}=await one(browser,i+1,plan[i]);
      samples.push(item);
      if(!module)appModuleStable=false;
      if(appModule&&module!==appModule)appModuleStable=false;
      appModule??=module;
      if(!stop&&pause)await wait(pause);
    }
  }finally{await browser.close();}
  const after=await appVersion();
    record({type:"window_finish",utc:stamp(),app_release:after,release_consistent:after===PRIOR_RELEASE&&appModuleStable,attempts,round_attempts:attempts-PREVIOUS,browser_reserved:reserve,budget_upper_bound:attempts+reserve,stop,
    profiles:["weak","4g"].map(profile=>{
      const rows=samples.filter(s=>s.profile===profile);
      const successful=rows.filter(s=>s.visible_ms!==null);
      return {profile,planned:plan.filter(p=>p[0]===profile).length,completed:successful.length,failed:rows.length-successful.length,
        visible_median_ms:med(successful.map(s=>s.visible_ms))};
    })
  });
  if(samples.length!==plan.length||samples.some(s=>s.visible_ms===null)||stop||after!==PRIOR_RELEASE||!appModuleStable)process.exitCode=1;
}catch {record({type:"preflight_or_runner_stopped",utc:stamp(),attempts,stop});process.exitCode=1;}
