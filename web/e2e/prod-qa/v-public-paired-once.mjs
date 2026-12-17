// Public GET only. Both arms use the same runner and the same Chromium binary.
import { chromium } from '@playwright/test';
const base='https://l.maplayer.top';
const allowed=new Set(['https://l.maplayer.top','https://o.maplayer.top','https://auth.maplayer.top']);
const views=[['mobile',375,812],['desktop',1440,900]];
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
async function arm(phase,release) {
 const browser=await chromium.launch();
 try {
  for(const [device,width,height] of views)for(const [profile,latency,downloadThroughput,uploadThroughput] of profiles){
    const samples=[];
    for(let i=0;i<3;i++){
      const ctx=await browser.newContext({viewport:{width,height},locale:'zh-CN',serviceWorkers:'block'});
      try {
        const page=await ctx.newPage(), cdp=await ctx.newCDPSession(page), tracked=new Map(), docs=[];
        const kindBytes={idpJs:0,idpFont:0,idpCss:0,idpOther:0}; let infos=0, count=0, bytes=0, appBytes=0;
        const addBytes=(r,n)=>{bytes+=n; if(r?.app)appBytes+=n;else if(r)kindBytes[r.group]+=n;};
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions',{offline:false,latency,downloadThroughput,uploadThroughput});
        cdp.on('Network.requestWillBeSent',ev=>{
          const url=new URL(ev.request.url);
          if(!allowed.has(url.origin))return;
          if(ev.redirectResponse){
            addBytes(tracked.get(ev.requestId),ev.redirectResponse.encodedDataLength??0);
            if(ev.type==='Document'){const x=transport(ev.redirectResponse);if(x)docs.push(x);}
          }
          count++;
          if(url.pathname.endsWith('/challenge-info'))infos++;
          const group=ev.type==='Font'?'idpFont':ev.type==='Script'?'idpJs':ev.type==='Stylesheet'?'idpCss':'idpOther';
          tracked.set(ev.requestId,{app:url.origin===base,group});
        });
        cdp.on('Network.responseReceived',ev=>{
          if(ev.type==='Document'&&ev.response.status>=200&&ev.response.status<300){
            const x=transport(ev.response);if(x)docs.push(x);
          }
        });
        cdp.on('Network.loadingFinished',ev=>{if(tracked.has(ev.requestId))addBytes(tracked.get(ev.requestId),ev.encodedDataLength);});
        const start=Date.now();
        const r=await page.goto(base+'/',{waitUntil:'commit',timeout:25000});
        if(!r?.ok())throw Error();
        await page.waitForURL(url=>url.origin!==base&&allowed.has(url.origin),{waitUntil:'commit',timeout:30000});
        await page.locator('input[type=email]:visible,input[name=username]:visible,input[autocomplete=username]:visible,input[type=password]:visible').first().waitFor({state:'visible',timeout:15000});
        const end=Date.now();
        if(docs.length<2||!allowed.has(new URL(page.url()).origin))throw Error();
        const idpTtfb=await page.evaluate(()=>Math.round(performance.getEntriesByType('navigation')[0]?.responseStart??0));
        const serverState=await page.evaluate(()=>document.querySelector('#login-challenge-start')!==null?'after':'before'); if(serverState!==phase||infos!==1) throw Error();
        samples.push({ms:end-start,bytes,appBytes,infos,...kindBytes,http:count,docHops:docs.length,idpTtfb,docs});
      } catch {
        console.log(JSON.stringify({phase,device,profile,sample:i+1,failed:true}));
        throw Error();
      } finally {await ctx.close();}
    }
    const metricKeys=['ms','bytes','appBytes','http','docHops','idpTtfb','idpJs','idpCss','idpFont','idpOther','infos'];
    console.log(JSON.stringify({phase,device,profile,release,samples:samples.length,
      median:Object.fromEntries(metricKeys.map(k=>[k,med(samples.map(s=>s[k]))])),
      timesMs:samples.map(s=>s.ms), transports:samples.map(s=>s.docs)}));
  }
 } finally {await browser.close();}
 if(await state()!==phase)throw Error();
}
try {
  if(['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'].some(k=>process.env[k]))throw Error();
  const before=await version();
  if(!before||await state()!=='before')throw Error();
  await arm('before',before);
  console.log(JSON.stringify({state:'waiting-for-release',before}));
  let after=null;
  for(let i=0;i<38;i++){
    await wait(60000);
    if(await state()==='after'){after=await version();if(after)break;}
  }
  if(!after)throw Error();
  await arm('after',after);
  console.log(JSON.stringify({state:'paired-complete',before,after,anonymousOnly:true,sameRunner:true}));
} catch {
  console.log('paired-measurement-incomplete');
  process.exitCode=1;
}
