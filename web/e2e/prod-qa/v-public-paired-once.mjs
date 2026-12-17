// Public GET only. Both arms use the same runner and the same Chromium binary.
import { chromium } from '@playwright/test';
const base='https://l.maplayer.top';
const allowed=new Set(['https://l.maplayer.top','https://o.maplayer.top','https://auth.maplayer.top']);
const views=[['desktop',1440,900]]; // one fixed follow-up for the two incomplete desktop groups; no retries
const profiles=[['weak',400,50000,50000],['4g-profile',80,1250000,250000]];
const med=xs=>[...xs].sort((a,b)=>a-b)[Math.floor(xs.length/2)];
const shaOk=x=>typeof x==='string'&&/^[a-f0-9]{40}$/u.test(x);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function read(url) {
  try {
    const r=await fetch(url,{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(12000)});
    return r.ok?await r.json():null;
  } catch {return null;}
}
const version=async()=>{const d=await read(base+'/runtime-version.json');return shaOk(d?.sha)?d.sha:null;};
async function state(){
 try{ const r=await fetch('https://auth.maplayer.top/login/ck',{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(12000)});
 if(!r.ok)return 'unreadable';return (await r.text()).includes('id="login-challenge-start"')?'after':'before'; }catch{return 'unreadable';}
}
const cached=x=>/no-store/i.test(x)?'no-store':/immutable/i.test(x)?'immutable':/no-cache|max-age=0\b/i.test(x)?'revalidate':x?'other':'unset';
function transport(response) {
  const u=new URL(response.url);
  if (!allowed.has(u.origin)) return null;
  const protocol = ['h2','h3','http/1.1'].includes(response.protocol) ? response.protocol : 'other';
  const key=Object.keys(response.headers||{}).find(x=>x.toLowerCase()==='cf-ray');
  const suffix=String(response.headers?.[key]??'').match(/-([A-Z]{3})$/u);
  const pop=suffix?.[1]??'unknown';
  const doc=u.origin===base?'app':u.hostname==='o.maplayer.top'?'protocol-bridge':u.pathname.endsWith('/authorize')?'host-authorize':'tenant-ui';
  const cache = cached(response.headers?.['cache-control']||'');
  return {doc,protocol,pop,status:response.status,cache};
}
async function productState(){try{const r=await fetch(base+"/",{cache:"no-store",redirect:"error",signal:AbortSignal.timeout(12000)});if(!r.ok)return "unreadable";const html=await r.text();return html.includes("preloadLogin")&&html.includes("selected = selected.concat(")?"after":"before";}catch{return "unreadable";}}
async function arm(phase,release){
 const siteState=await state();
 if(!release||siteState!=='after')throw Error();
 const browser=await chromium.launch();let failed=0;
 try{for(const [device,width,height] of views)for(const [profile,latency,downloadThroughput,uploadThroughput] of profiles){
  const samples=[];
  for(let i=0;i<3;i++){
   const ctx=await browser.newContext({viewport:{width,height},locale:"zh-CN",serviceWorkers:"block"});let stage="context",infos=0,count=0,bytes=0,appBytes=0,marker=null,assets={js:null,font:null,css:null},docs=[],kindBytes={idpJs:0,idpFont:0,idpCss:0,idpOther:0};
   const timeline=[],issues=[],outstanding=new Map();let start=Date.now(),view=async()=>({kind:"unknown"}); const elapsed=()=>Date.now()-start;
   try{
    const page=await ctx.newPage(),cdp=await ctx.newCDPSession(page),track=new Map();
    const aliases=u=>u.origin===base?"app":u.hostname==="o.maplayer.top"?"issuer":"idp";
    view=()=>Promise.race([page.evaluate(()=>({kind:"observation",ready:["loading","interactive","complete"].includes(document.readyState)?document.readyState:"other",spinner:!!document.querySelector("main.auth-page .spinner"),statusLink:!!document.querySelector('main.auth-page a[href="https://status.maplayer.top/"]'),idpInputs:!!document.querySelector("input[name=username],input[autocomplete=username],input[type=email]")})).catch(()=>({kind:"context-changed"})),wait(1000).then(()=>({kind:"snapshot-timeout"}))]);
    page.on("pageerror",e=>{if(issues.length<10)issues.push({kind:"pageerror",name:["TypeError","Error","SyntaxError"].includes(e.name)?e.name:"other",at:elapsed()});});
    const add=(r,n)=>{bytes+=n;if(r?.app)appBytes+=n;else if(r)kindBytes[r.group]+=n;};
    await cdp.send("Network.enable");await cdp.send("Network.emulateNetworkConditions",{offline:false,latency,downloadThroughput,uploadThroughput});
    cdp.on("Network.requestWillBeSent",ev=>{
     const u=new URL(ev.request.url);if(!allowed.has(u.origin))return;
     if(ev.type==="Document"&&timeline.length<20)timeline.push({kind:"document-start",route:aliases(u),at:elapsed()});
     outstanding.set(ev.requestId,{origin:aliases(u),type:['Script','Stylesheet','Font','Document','Fetch','XHR'].includes(ev.type)?ev.type:"other",at:elapsed()});
     if(ev.redirectResponse){add(track.get(ev.requestId),ev.redirectResponse.encodedDataLength??0);if(ev.type==="Document"){const x=transport(ev.redirectResponse);if(x)docs.push(x);}}
     count++;if(u.pathname.endsWith("/challenge-info"))infos++;
     const group=ev.type==='Font'?'idpFont':ev.type==='Script'?'idpJs':ev.type==='Stylesheet'?'idpCss':'idpOther';
     track.set(ev.requestId,{app:u.origin===base,group});
    });
    cdp.on("Network.responseReceived",ev=>{const u=new URL(ev.response.url);if(!allowed.has(u.origin))return;
      if(ev.type==="Document"&&timeline.length<20)timeline.push({kind:"document-response",route:aliases(u),status:ev.response.status,at:elapsed()});
      if(ev.response.status>=400&&issues.length<10)issues.push({kind:"http",route:aliases(u),type:ev.type,status:ev.response.status,at:elapsed()});
      if(ev.type==="Document"&&ev.response.status>=200&&ev.response.status<300){const x=transport(ev.response);if(x)docs.push(x);}
      if(u.hostname==="auth.maplayer.top"&&u.pathname.startsWith("/assets/")){
       const which=ev.type==="Script"?"js":ev.type==="Font"?"font":ev.type==="Stylesheet"?"css":null;
       if(which)assets[which]=cached(ev.response.headers["cache-control"]||"");
      }
    });
    cdp.on("Network.loadingFinished",ev=>{outstanding.delete(ev.requestId);if(track.has(ev.requestId))add(track.get(ev.requestId),ev.encodedDataLength);});
    cdp.on("Network.loadingFailed",ev=>{const q=outstanding.get(ev.requestId);if(q&&issues.length<10)issues.push({kind:"network",...q,end:elapsed(),class:/TIMED_OUT/.test(ev.errorText)?"timeout":/CONNECTION_RESET|CONNECTION_CLOSED/.test(ev.errorText)?"connection-closed":/NAME_NOT_RESOLVED/.test(ev.errorText)?"dns":/ABORTED/.test(ev.errorText)?"aborted":"other"});outstanding.delete(ev.requestId);});
    stage="app-document";start=Date.now();const resp=await page.goto(base+"/",{waitUntil:"commit",timeout:25000});if(!resp?.ok())throw Error();
    stage="auth-navigation";await page.waitForURL(u=>u.origin!==base&&allowed.has(u.origin),{waitUntil:"commit",timeout:30000});
    stage="visible-input";await page.locator('input[type=email]:visible,input[name=username]:visible,input[autocomplete=username]:visible,input[type=password]:visible').first().waitFor({state:'visible',timeout:15000});
    const end=Date.now();stage="document-chain";if(docs.length<2)throw Error();
    stage="active-ui";marker=await page.evaluate(()=>Boolean(document.querySelector("#login-challenge-start")));if(marker!==true)throw Error();
    stage="policy-read-count";if(infos!==1)throw Error();
    const idpTtfb=await page.evaluate(()=>Math.round(performance.getEntriesByType("navigation")[0]?.responseStart??0));
    const sample={ms:end-start,bytes,appBytes,infos,...kindBytes,http:count,docHops:docs.length,idpTtfb};
    samples.push(sample);console.log(JSON.stringify({phase,device,profile,i:i+1,...sample,docs,assets,timeline,issues}));
   }catch{failed++;console.log(JSON.stringify({phase,device,profile,i:i+1,failed:true,stage,infos,count,marker,docs,assets,timeline,issues,pending:[...outstanding.values()].slice(0,12),ms:elapsed(),view:await view()}));}
   finally{await ctx.close();}
  }
  if(samples.length===3)console.log(JSON.stringify({summary:true,phase,release,device,profile,median:Object.fromEntries(Object.keys(samples[0]).map(k=>[k,med(samples.map(s=>s[k]))]))}));
 }}
 finally{await browser.close();}
 if(failed||await state()!=="after"||await productState()!==phase)throw Error();
}
try{if(['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'].some(k=>process.env[k]))throw Error();const release=await version();if(release!=="1e659e7fa3722844383dad88227b298076c1a58a"||await productState()!=="after"||await state()!=="after")throw Error();console.log(JSON.stringify({diagnostic:"desktop-only",release}));await arm("after",release);if(await version()!==release)throw Error();console.log(JSON.stringify({diagnostic:"complete",release}));}catch{console.log("public-check-incomplete");process.exitCode=1;}
