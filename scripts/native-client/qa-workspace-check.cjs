const {chromium}=require("playwright"), crypto=require('node:crypto'),http=require('node:http'),fs=require('node:fs');
let stage="discovery";
const acct=JSON.parse(process.env.QA_B); delete process.env.QA_B
const check=v=>{if(!v)throw Error('blocked')}
const fresh=()=>crypto.randomBytes(32).toString('base64url')
;(async()=>{
const browser=await chromium.launch({channel:'chrome'})
const client_id=process.env.SURREAL_CK_OIDC_CLIENT_ID,redirect_uri="http://127.0.0.1:43123/auth/callback",state=fresh(),code_verifier=fresh()
let server
try{
const page=await browser.newPage(),request=page.request
const d=await (await request.get('https://o.maplayer.top/t/ck/.well-known/openid-configuration',{timeout:60000})).json()
check(d.authorization_endpoint.startsWith('https://o.maplayer.top/') && d.token_endpoint.startsWith('https://o.maplayer.top/') && acct.email==='qa-jiji-real-1227-b@qa.maplayer.top')
let resolve
const done=new Promise(r=>resolve=r)
server=http.createServer((req,res)=>{const u=new URL(req.url,redirect_uri);if(u.pathname!='/auth/callback'||u.searchParams.get('state')!==state||!u.searchParams.get('code'))return res.writeHead(400).end();resolve(u.searchParams.get('code'));res.end('OK')})
await new Promise(r=>server.listen(43123,'127.0.0.1',r))
stage='sign-in'
await page.goto(d.authorization_endpoint+'?'+new URLSearchParams({response_type:'code',prompt:'login',client_id,redirect_uri,scope:'openid',audience:process.env.SURREAL_CK_OIDC_AUDIENCE,state,nonce:fresh(),code_challenge:crypto.createHash('sha256').update(code_verifier).digest('base64url'),code_challenge_method:'S256'}),{waitUntil:'domcontentloaded',timeout:60000})
stage='login-form'; await page.waitForURL(/^https:\/\/auth\.maplayer\.top\/login\/ck\?/, {timeout:60000})
await page.locator('[autocomplete=username]').fill(acct.email)
await page.locator('[type=password]').fill(acct.pass)
await page.locator('button[type=submit]').click()
stage='authorization'; const code=await Promise.race([done,new Promise((_,rej)=>setTimeout(()=>rej(Error()),45000).unref())])
stage='exchange'
const token=await (await request.post(d.token_endpoint,{form:{code,code_verifier,client_id,redirect_uri,grant_type:'authorization_code'},maxRedirects:0})).json()
check(token.access_token)
console.log('Authenticated synthetic subject');const headers={Authorization:'Bearer '+token.access_token}, api='https://l.maplayer.top/api/session/'
stage='workspace'
const list=await (await request.get(api+'workspaces',{headers})).json()
for (const w of list.workspaces) if(/^jiji-real-1227-[ab]$/.test(w.slug)) console.log('Test workspace',w.slug,w.role)
const ws=list.workspaces.find(w=>w.slug==='jiji-real-1227-a')
check(ws&&ws.role==='participant')
const scope=await (await request.post(api+'switch-workspace',{headers,data:{workspaceSlug:ws.slug},maxRedirects:0})).json()
check(scope.accessToken);console.log('Workspace selected')
stage='ice'
const ice=await request.post('https://l.maplayer.top/api/meeting/ice-servers',{headers:{Authorization:'Bearer '+scope.accessToken},maxRedirects:0})
console.log('ICE HTTP',ice.status())
if(ice.ok()){
 const servers=(await ice.json()).iceServers
 console.log('ICE protocols',servers.flatMap(x=>x.urls.map(u=>[u.split(':')[0], u.includes('transport=tcp')?'tcp':'udp',!!x.credential])))
}
stage='db'
const sql=fs.readFileSync('native-identity/src/members.rs','utf8').match(/MEMBERS_QUERY: &str = "([^"]+)"/)[1]
await page.goto('about:blank')
const outcome=await page.evaluate(async({db,token,sql})=>{
const socket=new WebSocket('wss://data.maplayer.top/rpc','json')
await new Promise((r,j)=>{socket.onopen=r;socket.onerror=j})
const report=[]
let id=0
for(const [method,params] of [['authenticate',[token]],['use',['main',db]],['query',[sql,{}]]]){
const msg=await new Promise((r,j)=>{socket.onmessage=e=>r(JSON.parse(e.data));socket.onclose=j;socket.send(JSON.stringify({id:++id,method,params}))})
report.push({method,idType:typeof msg.id,idOk:msg.id===id,keys:Object.keys(msg),error:msg.error?.code,kind:msg.error?.kind,status:msg.result?.[0]?.status,count:msg.result?.[0]?.result?.length})
if(msg.error)break}
socket.close();return report
},{db:ws.dbName,token:scope.accessToken,sql})
console.log(outcome);check(outcome.length===3 && outcome[2].status==='OK')
}finally{server?.close();await browser.close()}
})().catch(e=>{console.log(stage,e.name);process.exitCode=1})
