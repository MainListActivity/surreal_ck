// Anonymous: no inputs, login attempts, credentials, raw requests, artifacts, or body logging.
import { chromium } from '@playwright/test';
const base='https://l.maplayer.top';
const allowed=new Set(['https://l.maplayer.top','https://o.maplayer.top','https://auth.maplayer.top']);
const grids=[['mobile',375,812],['desktop',1440,900]];
const profiles=[['weak',400,50000,50000],['4g-profile',80,1250000,250000]];
const med=xs=>[...xs].sort((a,b)=>a-b)[Math.floor(xs.length/2)];
async function version(){
  try {
    const r=await fetch(base+'/runtime-version.json',{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15000)});
    const j=await r.json();return /^[a-z0-9]{40}$/.test(j.sha)?j.sha:'';
  } catch{return '';}
}
const release=await version();
if(!release){console.log('release-check-failed');process.exit(1);}
let b;let failed=false;let pop='';
try {
  b=await chromium.launch();
  for (const [device,width,height] of grids) for(const [profile,latency,downloadThroughput,uploadThroughput] of profiles){
    const all=[];
    for(let i=0;i<3;i++){
      const ctxt=await b.newContext({viewport:{width,height},locale:'zh-CN',serviceWorkers:'block'});
      try {
        const page=await ctxt.newPage(), cdp=await ctxt.newCDPSession(page), reqs=new Map();
        let count=0, hops=0, bytes=0, net=0, peakAppBytes=0;
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions',{offline:false,latency,downloadThroughput,uploadThroughput});
        cdp.on('Network.requestWillBeSent',ev=>{
          const url=new URL(ev.request.url);
          if(!allowed.has(url.origin))return;
          count++; reqs.set(ev.requestId,{app:url.origin===base});
          if(ev.redirectResponse)bytes+=ev.redirectResponse.encodedDataLength??0;
          if(ev.type==='Document')hops++;
        });
        cdp.on('Network.loadingFinished',ev=>{
          if(!reqs.has(ev.requestId))return;
          bytes+=ev.encodedDataLength;if(reqs.get(ev.requestId).app)peakAppBytes+=ev.encodedDataLength;
        });
        const started=Date.now();
        const r=await page.goto(base+'/',{waitUntil:'commit',timeout:25000});
        pop=(await r?.headerValue('cf-ray'))?.match(/-[A-Z]{3}$/)?.[0].slice(1)??pop;
        await page.waitForURL(url=>url.origin!==base&&allowed.has(url.origin),{waitUntil:'commit',timeout:30000});
        await page.locator('input[type=email]:visible,input[name=username]:visible,input[autocomplete=username]:visible,input[type=password]:visible').first().waitFor({state:'visible',timeout:15000});
        const end=Date.now();
        const finalOrigin=new URL(page.url()).origin;
        if(!allowed.has(finalOrigin)||!r?.ok())throw Error();
        const finalDoc=await page.evaluate(()=>{const e=performance.getEntriesByType('navigation')[0];return e?Math.round(e.responseStart):0;});
        all.push({ms:end-started,bytes,appBytes:peakAppBytes,http:count,docHops:hops,idpDocumentTtfbMs:finalDoc});
      } catch {
        failed=true;console.log(JSON.stringify({device,profile,failed:true,index:i+1}));
      } finally {await ctxt.close();}
    }
    if(all.length===3)console.log(JSON.stringify({device,profile,pop,samples:all.length,median:Object.fromEntries(Object.keys(all[0]).map(k=>[k,med(all.map(v=>v[k]))])),times:all.map(s=>s.ms)}));
  }
} catch {failed=true;console.log('browser-launch-failed');}
finally {if(b)await b.close();}
if(await version()!==release){failed=true;console.log('release-changed-samples-invalid');}
console.log(JSON.stringify({release,pop,anonymousOnly:true}));
process.exitCode=failed?1:0;
