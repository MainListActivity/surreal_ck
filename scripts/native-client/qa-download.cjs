const { chromium }=require("playwright"),assert=require("node:assert/strict");
(async()=>{const b=await chromium.launch({channel:'chrome'});try{
for(const [os,ua,touch] of [['macos','Macintosh; Intel Mac OS X 10_15_7',0],['linux','X11; Linux x86_64',0],['windows','Windows NT 10.0; Win64; x64',0],['android','Linux; Android 14; K',5],['ipad','Macintosh; Intel Mac OS X 10_15_7',5]]){
 const p=await b.newPage({userAgent:'Mozilla/5.0 ('+ua+') AppleWebKit/537.36',viewport:{width:touch?390:1366,height:844}});
 await p.addInitScript(n=>Object.defineProperty(navigator,'maxTouchPoints',{get:()=>n}),touch);
 const base=process.argv[2], dir=process.argv[3];
 await p.goto(base+'/zh/#download',{waitUntil:'domcontentloaded'});
 const main=p.locator('[data-client-download]');
 await p.locator('#download').scrollIntoViewIfNeeded();
 if(os==='ipad'){assert.equal(await main.isVisible(),false);continue}
 await main.waitFor({state:'visible',timeout:5000});
 assert.equal(await main.getAttribute('href'),await p.locator('[data-platform="'+os+'"]').getAttribute('href'));
 await p.locator('#download').screenshot({path:dir+'/'+os+'-site.png'});
 const [download]=await Promise.all([p.waitForEvent('download',{timeout:120000}),main.click()]);
 await download.saveAs(dir+'/'+download.suggestedFilename());
 console.log(os,download.suggestedFilename());await p.close()
}
}finally{await b.close()}})()
