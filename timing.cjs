const {chromium}=require('playwright'),fs=require('fs');
(async()=>{
 const url=fs.readFileSync(0,'utf8');
 if(new URL(url).origin!=='https://o.maplayer.top')throw Error();
 const {email,pass}=JSON.parse(process.env.QA_INPUT);
 delete process.env.QA_INPUT;
 if(!/^qa-jiji-observe-1230-b@qa\.maplayer\.top$/.test(email))throw Error();
 const b=await chromium.launch({headless:true,args:['--disable-http2','--disable-quic']});
 try {
  const p=await b.newPage();
  p.setDefaultTimeout(65000);
  await p.goto(url,{waitUntil:'domcontentloaded'});
  await p.waitForURL(/^https:\/\/auth\.maplayer\.top\/login\/ck/);
  const check=()=>{const u=new URL(p.url());if(u.origin!=='https://auth.maplayer.top'||u.pathname!=='/login/ck')throw Error()};
  for(const [selector,v] of [['input[autocomplete=username]',email],['input[type=password]',pass]]){const f=p.locator(selector+':visible');await f.waitFor();check();await f.fill(v)}
  check();await p.locator('button[type=submit]:visible').click();
  await p.waitForURL(/^http:\/\/127\.0\.0\.1:43123\/auth\/callback/,{waitUntil:'commit'});
 }finally{await b.close()}
})().catch(()=>{process.exitCode=1})
