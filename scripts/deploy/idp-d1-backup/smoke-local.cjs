// Synthetic smoke only. It has no remote Cloudflare configuration or egress.
const fs=require("node:fs"), assert=require("node:assert/strict"), c=require("node:crypto");
const dir=require("node:path").resolve(process.argv[2]);
const {Miniflare,convertV4MiniflareOptions}=require("node:module").createRequire(require.resolve("wrangler/package.json",{paths:[process.env.MA_HONO_ROOT]}))("miniflare");
const dump=JSON.parse(fs.readFileSync(dir+"/snapshot-statements.json"));
const manifest=JSON.parse(fs.readFileSync(dir+"/snapshot.sql","utf8").split("\n")[0].slice("-- D1-MANIFEST ".length));
const mf=new Miniflare(convertV4MiniflareOptions({
  script:fs.readFileSync(dir+"/bundle/index.js","utf8"), modules:true,
  compatibilityDate:"2026-03-21", bindings:{EMAIL_MODE:"off"},
  d1Databases:{DB:"idp-drill"}, kvNamespaces:["ADMIN_SESSIONS_KV","USER_SESSIONS_KV","REGISTRATION_TOKENS_KV"],
  r2Buckets:["KEY_MATERIAL_R2"], outboundService:async()=>{throw Error("external network blocked")}
}));
const expected="https://o.idp.example.test/t/drill", callback="https://app.example.test/callback";
const fetcher=(url,opts)=>mf.dispatchFetch(url,{redirect:"manual",...opts});
const form=(body,origin)=>({method:"POST",body:new URLSearchParams(body),headers:{"content-type":"application/x-www-form-urlencoded",...(origin?{origin}:{})}});
(async()=>{
 try{
  const db=await mf.getD1Database("DB");
  await db.batch(dump.map(sql=>db.prepare(sql)));
  for(const [table,count] of Object.entries(manifest.counts)){
    assert.match(table,/^[a-zA-Z_][a-zA-Z_0-9]*$/);
    assert.equal(await db.prepare('SELECT count(*) n FROM "'+table+'"').first("n"),count);
  }
  const {results:schema}=await db.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_schema
    WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND sql IS NOT NULL
    ORDER BY type,name,tbl_name,sql`).all();
  const schemaJson=JSON.stringify(schema.map(r=>[r.type,r.name,r.tbl_name,r.sql]));
  assert.equal(c.createHash("sha256").update(schemaJson).digest("hex"),manifest.schema_sha256);
  const [{results:qc},{results:fk}]=await db.batch([db.prepare("PRAGMA quick_check"),db.prepare("PRAGMA foreign_key_check")]);
  assert.deepEqual(qc,[{quick_check:"ok"}]);assert.equal(fk.length,0);
  const verifier=c.randomBytes(32).toString("base64url"), challenge=c.createHash("sha256").update(verifier).digest("base64url");
  const state=c.randomUUID(), nonce=c.randomUUID();
  const authorize=await fetcher(expected+"/authorize?"+new URLSearchParams({client_id:"client-fixture",redirect_uri:callback,response_type:"code",scope:"openid",state,nonce,code_challenge:challenge,code_challenge_method:"S256"}));
  assert.equal(authorize.status,302);
  const frontDoor=new URL(authorize.headers.get("location"));
  assert.equal(frontDoor.origin,"https://auth.idp.example.test");
  const toLogin=await fetcher(frontDoor.toString());
  assert.equal(toLogin.status,302);
  const ch=new URL(toLogin.headers.get("location")).searchParams.get("login_challenge");
  assert.ok(ch);
  const password=await fetcher("https://auth.idp.example.test/api/login/drill/password",form({login_challenge:ch,username:"fixture",password:"synthetic-recovery-smoke-password"},"https://auth.idp.example.test"));
  assert.equal(password.status,200);
  const cb=new URL((await password.json()).redirect_uri);
  assert.equal(cb.origin+cb.pathname,callback);assert.equal(cb.searchParams.get("state"),state);
  const req=()=>form({grant_type:"authorization_code",client_id:"client-fixture",code:cb.searchParams.get("code"),redirect_uri:callback,code_verifier:verifier});
  const token=await fetcher(expected+"/token",req());assert.equal(token.status,200);
  const body=await token.json(), keys=await (await fetcher(expected+"/jwks.json")).json();
  const fromMa=require("node:module").createRequire(process.env.MA_HONO_ROOT+"/package.json");
  const jose=await import(require("node:url").pathToFileURL(fromMa.resolve("jose")).href);
  const {payload}=await jose.jwtVerify(body.id_token,jose.createLocalJWKSet(keys),{issuer:expected,audience:"client-fixture"});
  assert.equal(payload.sub,"user-fixture");assert.equal(payload.nonce,nonce);
  const retry=await fetcher(expected+"/token",req()); assert.equal(retry.status,400);
  console.log(JSON.stringify({tables:Object.keys(manifest.counts).length,quick_check:"ok",fk:0,schema:"match",authorize:authorize.status,password:password.status,token:token.status,jwks_signature:"ok",issuer_audience_subject_nonce:"match",same_code_replay:retry.status}));
 }finally{await mf.dispose()}
})().catch(e=>{console.error(e);process.exitCode=1});
