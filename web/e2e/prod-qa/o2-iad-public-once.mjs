import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
const APP="https://l.maplayer.top";
export const PORTAL_PATH="/claims/probe-slug/probe-token";
export const STATUS_PATH="/api/claims-portal/probe-slug/probe-token/status";
const TARGET=APP+PORTAL_PATH;
const BRANCH="refs/heads/dot/o2-iad-public-1217";
const isIad = ray => typeof ray==="string" && /^[a-f0-9]+-IAD$/iu.test(ray);
const failure = e => e==="net::ERR_ABORTED" ? "browser_aborted" :
  e==="net::ERR_TIMED_OUT" ? "transport_timeout" :
  e==="net::ERR_CONNECTION_RESET" ? "connection_reset" : "transport_other";
const utc=()=>new Date().toISOString();
const elapsed=start=>Math.round((performance.now()-start)*10)/10;

export function allowed(url,method,initial,probeAlreadySent) {
  let u;
  try {u=new URL(url);} catch {return false;}
  if(method!=="GET"||u.origin!==APP||u.username||u.password)return false;
  if(initial)return u.href===TARGET;
  if(u.pathname===STATUS_PATH)return !probeAlreadySent&&!u.search&&!u.hash;
  return u.pathname.startsWith("/assets/")||u.pathname.startsWith("/favicon");
}

export async function sample(chromium,index){
  const startUtc=utc();
  let browser, docStatus=null, docIad=false, permittedStatusRequests=0, began=null, clock=0, firstReq, result;
  let resolve;
  const observed=new Promise(done=>{resolve=done;});
  function record(category,http=null,statusIad=false){
    if(result)return;
    result={category,http,statusIad,requestUtc:began,finishedUtc:utc(),elapsedMs:began===null?null:elapsed(clock)};
    resolve(result);
  }
  try {
    browser=await chromium.launch({headless:true});
    const ctx=await browser.newContext({locale:"zh-CN",viewport:{width:375,height:740},
      deviceScaleFactor:1,isMobile:true,hasTouch:true,serviceWorkers:"block"});
    const page=await ctx.newPage();
    const cdp=await ctx.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions",{offline:false,latency:400,downloadThroughput:50000,uploadThroughput:50000,connectionType:"cellular3g"});
    await ctx.route("**/*",async route=>{
      try {
        const q=route.request(), url=new URL(q.url()), main=q.isNavigationRequest()&&q.frame()===page.mainFrame();
        if(!allowed(q.url(),q.method(),main,permittedStatusRequests>0)){await route.abort();return;}
        if(url.pathname===STATUS_PATH) permittedStatusRequests++;
        await route.continue();
      } catch {await route.abort().catch(()=>undefined);}
    });
    page.on("request",req=>{
      try{
        const u=new URL(req.url());
        if(!firstReq&&req.method()==="GET"&&u.origin===APP&&u.pathname===STATUS_PATH&&!u.search){
          firstReq=req;began=utc();clock=performance.now();
        }
      }catch{/* fixed output only */}
    });
    page.on("requestfailed", req=>{
      if(req===firstReq)record(failure(req.failure()?.errorText));
    });
    page.on("response",res=>{
      if(res.request()!==firstReq)return;
      const http=res.status(), headers=res.headers(), iad=isIad(headers["cf-ray"]);
      const json=/^application\/(?:[\w.+-]*\+)?json(?:\s*;|$)/iu.test(headers["content-type"]??"");
      const expected=(http>=200&&http<300)||(http>=400&&http<500);
      const category=headers["cf-mitigated"]?"edge_challenge":!iad?"iad_unconfirmed":
        !json?"unexpected_response_type":!expected?"http_other":elapsed(clock)>8000?"late_response":"timely_endpoint_response";
      record(category,http,iad);
    });
    const doc=await page.goto(TARGET,{waitUntil:"commit",timeout:35_000});
    docStatus=doc?.status()??null;
    docIad=isIad(doc?.headers()["cf-ray"]);
    if(docStatus===200&&page.url()===TARGET)await Promise.race([observed,delay(29_000,undefined,{ref:false})]);
  }catch {/* log fixed output only; errors can contain URLs */}
  record(began===null?"request_not_observed":"completion_not_observed");
  await browser?.close().catch(()=>undefined);
  return {sample:index,startUtc,docStatus,docIad,permittedStatusRequests,...result};
}

function approved(env){
  return env.GITHUB_ACTIONS==="true"&&env.RUNNER_ENVIRONMENT==="github-hosted"&&env.GITHUB_EVENT_NAME==="push"
    &&env.GITHUB_REPOSITORY==="MainListActivity/surreal_ck"&&env.GITHUB_REF===BRANCH
    &&!["HTTP_PROXY","http_proxy","HTTPS_PROXY","https_proxy","ALL_PROXY","all_proxy"].some(k=>env[k]);
}
const emit = data=>process.stdout.write("O2_PROBE "+JSON.stringify(data)+"\n");
async function main(){
  if(!approved(process.env)){emit({phase:"summary",outcome:"runner_not_allowed"});return 2;}
  for(const name of ["DEBUG","PWDEBUG","NODE_DEBUG"])delete process.env[name];
  const {chromium}=await import("@playwright/test");
  let passing=0;
  for(let i=1;i<=5;i++){
    const r=await sample(chromium,i);
    if(r.docIad&&r.docStatus===200&&r.category==="timely_endpoint_response"&&r.permittedStatusRequests===1)passing++;
    emit(r);
  }
  emit({phase:"summary",samples:5,timelyIadEndpointResponses:passing,outcome:passing===5?"passed":"not_passed"});
  return passing===5?0:1;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const stop=()=>{emit({phase:"summary",outcome:"runner_internal"});process.exit(2);};
  process.on("unhandledRejection",stop);
  process.on("uncaughtException",stop);
  process.exitCode=await main().catch(()=>{emit({phase:"summary",outcome:"runner_internal"});return 2;});
}
