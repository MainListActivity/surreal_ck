// Internal child of paired-drill.mjs, receives synthetic data only. No remote bindings or network.
'use strict';
const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict'), c=require('node:crypto');
const {pathToFileURL}=require('node:url'), {createRequire}=require('node:module');
const [bundle,r2,ma]=process.argv.slice(2), tmp=fs.realpathSync(process.env.TMPDIR);
assert.ok(fs.realpathSync(r2).startsWith(tmp+path.sep));
const req=createRequire(path.join(ma,'package.json'));
const wr=req('wrangler'), {Miniflare,convertV4MiniflareOptions}=createRequire(req.resolve('wrangler/package.json'))('miniflare');
const {sql,seed,publicJwk}=JSON.parse(fs.readFileSync(0,'utf8'));
const source='https://o.idp.example.test/t/drill', auth='https://auth.idp.example.test', callback='https://app.example.test/callback';
const ref='signing-keys/tenant-fixture/drill-kid.json';
const form=body=>({method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',origin:auth},body:new URLSearchParams(body)});
let stage='boot';
async function round(oldCookie,oldToken) {
  const m=new Miniflare(convertV4MiniflareOptions({
    script:fs.readFileSync(bundle,'utf8'),modules:true,compatibilityDate:'2026-03-21',
    d1Databases:{DB:'synthetic-d1'},kvNamespaces:['ADMIN_SESSIONS_KV','USER_SESSIONS_KV','REGISTRATION_TOKENS_KV'],
    r2Buckets:['KEY_MATERIAL_R2'],bindings:{EMAIL_MODE:'off'},outboundService:async()=>{throw Error('no external access');}
  }));
  try {
    const db=await m.getD1Database('DB'), bucket=await m.getR2Bucket('KEY_MATERIAL_R2');
    for(const ns of ['ADMIN_SESSIONS_KV','USER_SESSIONS_KV','REGISTRATION_TOKENS_KV']) {
      assert.equal((await (await m.getKVNamespace(ns)).list()).keys.length,0);
    }
    stage='db_restore';
    const statements=wr.unstable_splitSqlQuery(sql);
    await db.batch(statements.map(s=>db.prepare(s)));
    assert.equal(await db.prepare('SELECT count(*) n FROM totp_credentials').first('n'),1);
    await bucket.put(ref,fs.readFileSync(path.join(r2,ref)));
    await bucket.put('totp-encryption-key',fs.readFileSync(path.join(r2,'totp-encryption-key')));
    const fetcher=(url,opts={})=>m.dispatchFetch(url,{...opts,redirect:'manual'});
    const probe=cookie=>fetcher(auth+'/api/passkey/drill/enroll/start',{method:'POST',headers:{
      origin:auth,'content-type':'application/json',cookie},body:'{}'});
    const jose=await import(pathToFileURL(req.resolve('jose')).href);
    const pinned=await jose.importJWK(publicJwk,'RS256');
    const jwks=await (await fetcher(source+'/jwks.json')).json();
    assert.ok(jwks.keys.some(k=>k.kid===publicJwk.kid && k.n===publicJwk.n && k.e===publicJwk.e));
    if(oldCookie){
      stage='stale_session'; assert.equal((await probe(oldCookie)).status,401);
      const prior=await jose.jwtVerify(oldToken,jose.createLocalJWKSet(jwks),{issuer:source,audience:'client-fixture'});
      assert.equal(prior.protectedHeader.kid,publicJwk.kid);
    }
    stage='authorize';
    const verifier=c.randomBytes(32).toString('base64url'), challenge=c.createHash('sha256').update(verifier).digest('base64url');
    const state=c.randomUUID(), nonce=c.randomUUID();
    const a=await fetcher(source+'/authorize?'+new URLSearchParams({client_id:'client-fixture',redirect_uri:callback,
      response_type:'code',scope:'openid',state,nonce,code_challenge:challenge,code_challenge_method:'S256'}));
    assert.equal(a.status,302);const dest=new URL(a.headers.get('location'));assert.equal(dest.origin,auth);
    const b=await fetcher(dest.toString()); assert.equal(b.status,302);
    const ch=new URL(b.headers.get('location')).searchParams.get('login_challenge');assert.ok(ch);
    stage='password';
    const login=await fetcher(auth+'/api/login/drill/password',form({login_challenge:ch,username:'fixture',password:'synthetic-recovery-smoke-password'}));
    const pw=await login.json(); assert.equal(login.status,200); assert.equal(pw.mfa_state,'pending_totp');assert.ok(!pw.redirect_uri);
    const {generateTotpCode}=await import(pathToFileURL(path.join(ma,'src/domain/mfa/totp-service.ts')).href);
    const code=await generateTotpCode(seed,Math.floor(Date.now()/30000));
    stage='totp';
    const mfa=await fetcher(auth+'/api/login/drill/mfa/totp/verify',{method:'POST',headers:{origin:auth,'content-type':'application/json'},
      body:JSON.stringify({login_challenge:ch,code})});
    assert.ok([200,302].includes(mfa.status));
    const target=mfa.status===302?mfa.headers.get('location'):(await mfa.json()).redirect_uri;
    const cb=new URL(target); assert.equal(cb.origin+cb.pathname,callback);assert.equal(cb.searchParams.get('state'),state);
    const cookie=mfa.headers.get('set-cookie')?.split(';')[0];assert.ok(cookie?.startsWith('user_session='));
    assert.equal((await probe(cookie)).status,200);
    stage='token';
    const request=()=>form({grant_type:'authorization_code',client_id:'client-fixture',code:cb.searchParams.get('code'),redirect_uri:callback,code_verifier:verifier});
    const tok=await fetcher(source+'/token',request());assert.equal(tok.status,200);
    const {id_token}=await tok.json();const validated=await jose.jwtVerify(id_token,pinned,{issuer:source,audience:'client-fixture'});
    assert.equal(validated.protectedHeader.kid,publicJwk.kid);assert.equal(validated.payload.sub,'user-fixture');
    assert.equal(validated.payload.nonce,nonce);assert.equal((await fetcher(source+'/token',request())).status,400);
    return {cookie,token:id_token};
  } finally { await m.dispose(); }
}
(async()=>{
  const before=await round(null,null);await round(before.cookie,before.token);
  console.log('synthetic_paired_result='+JSON.stringify({oldTokenWithRestoredJwks:true,newTokenWithPinnedKey:true,
    originalTotpLogin:true,staleSessionHttp:401,freshSessionHttp:200,authorizationCodeReplayHttp:400}));
})().catch(()=>{console.error('synthetic_login_failed stage='+stage);process.exitCode=1;});
