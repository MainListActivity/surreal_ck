// A bounded diagnostic of the normal anonymous login view. No signed-in data, POST, or raw request logs.
import { chromium } from '@playwright/test';

const origin="https://l.maplayer.top";
const issuer="https://o.maplayer.top";
const auth="https://auth.maplayer.top";
const allowed=new Set([origin,issuer,auth]);
const CAP=160;
const PREVIOUS=2; // discovery and JWKS preflight, charged before browser starts
const RESERVE_PER_CONTEXT=2;
const mode=process.argv[2]??"authorize-302";
const closeUtc=process.argv[3]??"";
const closeAt=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/u.test(closeUtc)?Date.parse(closeUtc):NaN;
const sha=/^[a-f0-9]{40}$/u;
const telemetryOrigin="https://static.cloudflareinsights.com";
const optionalBeacon=u=>u.origin===telemetryOrigin&&/^\/beacon\.min\.js(?:\/[\w-]+)?$/u.test(u.pathname);
let attempts=PREVIOUS, reserve=RESERVE_PER_CONTEXT, stop=null;
const atCap=()=>attempts+reserve>=CAP;
const outOfWindow=()=>!Number.isFinite(closeAt)||Date.now()>=closeAt;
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
const withDeadline=(task,ms)=>new Promise((ok,no)=>{
  const deadline=setTimeout(()=>no(Error("deadline")),ms);
  task.then(value=>{clearTimeout(deadline);ok(value);},error=>{clearTimeout(deadline);no(error);});
});
const med=a=>{const s=a.slice().sort((x,y)=>x-y); if(!s.length)return null;const i=Math.floor(s.length/2);return s.length%2?s[i]:rounded((s[i-1]+s[i])/2)};
function label(raw){
  const u=new URL(raw);
  if(u.origin===origin)return u.pathname==="/"?"app":"app_asset";
  if(optionalBeacon(u))return "optional_analytics";
  if(u.origin===issuer)return u.pathname==="/t/ck/authorize"?"issuer_authorize":"issuer_asset";
  if(u.origin===auth){
    if(u.pathname==="/api/t/ck/authorize")return "browser_authorize";
    if(u.pathname==="/api/login/ck/challenge-info")return "challenge_info";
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
  if(outOfWindow())stop??="observation_window_closed";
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
  let seen=0,visible=null,pop=null,analyticsDropped=0,appHtmlHandled=false,appModule=null,checkpoint=null;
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
    let halt, completed;
    const blocked=new Promise(resolve=>{halt=resolve;});
    const atAuthorize=new Promise(resolve=>{completed=resolve;});
    const guard=async promise=>Promise.race([promise,blocked.then(()=>{throw Error("guard");})]);
    cdp.on("Fetch.requestPaused", async e=>{
      const u=new URL(e.request.url);
      const deny=reason=>cdp.send("Fetch.failRequest",{requestId:e.requestId,errorReason:reason}).catch(()=>{});
      const route=label(u.href);
      if(e.responseStatusCode!==undefined||e.responseErrorReason!==undefined){
        // Only the normal browser authorization GET requested response-stage
        // observation. Consume its receipt without letting the browser follow.
        const safeNames=new Set(["location","cache-control","cf-ray","server-timing"]);
        const headers=Object.fromEntries((e.responseHeaders??[])
          .filter(h=>safeNames.has(h.name.toLowerCase()))
          .map(h=>[h.name.toLowerCase(),h.value]));
        const status=e.responseStatusCode??0;
        const suffix=String(headers["cf-ray"]??"").match(/-([A-Z]{3})$/u)?.[1]??null;
        let location=null;
        try{if(headers.location)location=new URL(headers.location,auth);}catch{ /* invalid redirect is a hard stop below */ }
        const noStore=/no-store/iu.test(headers["cache-control"]??"");
        const privateTiming=/cfg\.platform-d1|wait\.tenant|io\.session|auth_login_timing/iu.test(headers["server-timing"]??"");
        const ok=mode==="authorize-302"&&route==="browser_authorize"&&!stop&&status===302&&noStore&&!privateTiming
          &&location?.origin===auth&&location.pathname==="/login/ck";
        checkpoint={kind:"checkpoint",route,status,at_ms:t(),pop:suffix,no_store:noStore};
        docs.push(checkpoint);
        quotaStop(status);
        if(!ok)stop??="authorization_checkpoint_unexpected";
        await deny("Aborted");
        if(ok&&!stop)completed(checkpoint);
        else halt();
        return;
      }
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
        if(mode==="authorize-302"&&route==="tenant_page")stop??="checkpoint_not_intercepted";
        if(u.origin===issuer&&route!=="issuer_authorize")stop??="unexpected_issuer_path";
        if(u.origin===auth&&u.pathname.endsWith("/authorize")&&route!=="browser_authorize")stop??="unexpected_authorization_path";
        if(!allowed.has(u.origin)||e.request.method!=="GET"){
          if(e.request.method!=="GET") {
            // Categorize, never forward or expose an unknown non-GET request.
            stop??=u.origin===origin&&u.pathname==="/api/public/csp-report"?"local_csp_report_stopped":
              allowed.has(u.origin)&&u.pathname==="/cdn-cgi/rum"?"local_analytics_stopped":"unexpected_non_get";
          }else {
            stop??=u.hostname==="challenges.cloudflare.com"?"unexpected_challenge":"unknown_origin";
          }
        }
        if(outOfWindow())stop??="observation_window_closed";
        if(atCap())stop??="request_cap";
        if(stop){halt();await deny("Aborted");return;}
        attempts++;
      }
      const interceptResponse=mode==="authorize-302"&&route==="browser_authorize"&&e.request.method==="GET";
      await cdp.send("Fetch.continueRequest",{requestId:e.requestId,...(interceptResponse?{interceptResponse:true}:{})}).catch(()=>{});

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
    stage="auth_navigation";
    if(mode==="authorize-302"){
      await withDeadline(guard(atAuthorize),30000);
      if(seen!==0)throw Error("strategy_read_outside_checkpoint");
    }else{
      await guard(page.waitForURL(u=>u.origin===auth&&u.pathname==="/login/ck",{waitUntil:"commit",timeout:30000}));
      stage="first_input";
      await guard(page.locator("input[type=email]:visible,input[autocomplete=username]:visible,input[type=password]:visible").first().waitFor({state:"visible",timeout:15000}));
      // End immediately on visible input. Do not give unrelated scripts an
      // extra grace interval to send anything after the last observation.
      visible=t();stage="policy_shape";
      if(seen!==1||docs.filter(d=>d.kind==="response").length<5)throw Error("policy");
      const secure=docs.filter(d=>d.kind==="response"&&["issuer_authorize","browser_authorize","challenge_info"].includes(d.route));
      if(secure.length!==3||secure.some(d=>!d.no_store||d.private_timing_header))throw Error("no-store");
    }
  }catch {error={stage,stop:stop??null};}
  const pending=[...waiting.values()].slice(0,12);
  await context.close();
  const item={type:"sample",n,profile,utc,visible_ms:error?null:visible,authorize_ms:!error&&checkpoint?checkpoint.at_ms:null,pop,attempts:attempts-count0,docs,challenge_reads:seen,
    error,observed_input_ms:visible,pending,analytics_dropped:analyticsDropped,asset_slow:assetSlow.sort((a,b)=>b.ms-a.ms).slice(0,3),asset_errors:assetErrors};
  record(item);return {item,pause,appModule};
}
try{
  if(["HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","http_proxy","https_proxy","all_proxy"].some(k=>process.env[k]))throw Error("proxy");
  if(outOfWindow()){stop="observation_window_closed";throw Error("preflight");}
  if(atCap()||!["authorize-302","input-visible"].includes(mode))throw Error("preflight");
  const release=await appVersion();if(!release)throw Error("version_preflight");
  record({type:"window_start",mode,release,utc:stamp(),close_utc:closeUtc,prior_attempts:PREVIOUS,initial_reserve:reserve,cap:CAP,
    probe:"verify_optional_web_analytics_from_the_actual_page"});
  let appModule=null, appModuleStable=true;
  const browser=await chromium.launch({args:["--no-proxy-server"]});
  const samples=[];
  try{
    for(let i=0;i<plan.length&&!stop;i++){
      // Non-page requests can race cancellation (seen as one extra GET in a
      // loopback negative). Charge two safety slots per new page to this cap.
      reserve+=RESERVE_PER_CONTEXT;
      if(outOfWindow()){stop="observation_window_closed";break;}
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
    const endPoint=mode==="authorize-302"?"authorize_ms":"visible_ms";
  record({type:"window_finish",mode,utc:stamp(),app_release:after,release_consistent:after===release&&appModuleStable,attempts,round_attempts:attempts-PREVIOUS,browser_reserved:reserve,budget_upper_bound:attempts+reserve,stop,
    profiles:["weak","4g"].map(profile=>{
      const rows=samples.filter(s=>s.profile===profile);
      const successful=rows.filter(s=>s[endPoint]!==null);
      return {profile,planned:plan.filter(p=>p[0]===profile).length,completed:successful.length,failed:rows.length-successful.length,
        endpoint_median_ms:med(successful.map(s=>s[endPoint]))};
    })
  });
  if(samples.length!==plan.length||samples.some(s=>s[endPoint]===null)||stop||after!==release||!appModuleStable)process.exitCode=1;
}catch {record({type:"preflight_or_runner_stopped",utc:stamp(),attempts,stop});process.exitCode=1;}
