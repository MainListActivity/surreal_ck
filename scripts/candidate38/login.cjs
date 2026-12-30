const fs=require('fs'),{chromium}=require('playwright');
(async()=>{
 const k=process.argv[2],url=fs.readFileSync(0,'utf8');
 if(!/^[abc]$/.test(k)||new URL(url).origin!=='https://o.maplayer.top')throw Error();
 const {email,pass}=JSON.parse(fs.readFileSync(process.env.FIXTURE,'utf8'));
 if(email!=='qa-jiji-cand-1230-'+k+'@qa.maplayer.top')throw Error();
 const b=await chromium.launch({headless:true});
 try {
  const p=await b.newPage();
  p.setDefaultTimeout(80000);
  await p.goto(url,{waitUntil:'domcontentloaded'});
  await p.waitForURL(/^https:\/\/auth\.maplayer\.top\/login\/ck/);
  const check=()=>{const u=new URL(p.url());if(u.origin!=='https://auth.maplayer.top'||u.pathname!=='/login/ck')throw Error()};
  for(const [selector,v] of [['input[autocomplete=username]',email],['input[type=password]',pass]]){const f=p.locator(selector+':visible');await f.waitFor();check();await f.fill(v)}
  check();await p.locator('button[type=submit]:visible').click();
  await p.waitForURL(/^http:\/\/127\.0\.0\.1:43123\/auth\/callback/,{waitUntil:'commit'});
 }finally{await b.close()}
})().catch(()=>{process.exitCode=1})
