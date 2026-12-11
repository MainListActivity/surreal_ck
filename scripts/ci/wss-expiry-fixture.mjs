// 夹具仅监听回环；只签合成短票。真实 fork 验证 JWKS/participant 与 JWT exp；
// 这里的签发器不是生产 IdP。不得据此宣称生产签发寿命已调整。
import {createServer} from 'node:http';
import {generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {check, guarded, prove} from '../qa/wss-expiry.mjs';
await guarded(async()=>{
  const url=new URL(process.env.SURREAL_TEST_KIT_TIKV_HTTP??'');
  check(url.protocol==='https:' && url.hostname==='127.0.0.1' && /^\d+$/.test(url.port),'loopback_only');
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwk={...publicKey.export({format:'jwk'}),kid:randomUUID(),alg:'RS256',use:'sig'};
  const jwks=createServer((req,res)=>{if(req.url!=='/jwks.json'){res.writeHead(404).end();return;}
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({keys:[jwk]}));});
  await new Promise(resolve=>jwks.listen(0,'127.0.0.1',resolve));
  const issuer='http://127.0.0.1:'+jwks.address().port;
  const expected={issuer,client:'qa-web',audience:'qa-db',ns:'qa_expiry',db:'qa_wss_lab',subject:'subject',witness:'observer',maxTtl:60};
  const disabled=new Set();
  const mint=(sub,seconds)=>{
    check(!disabled.has(sub),'subject_disabled');
    const enc=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
    const now=Math.floor(Date.now()/1000);
    const body=enc({alg:'RS256',kid:jwk.kid,typ:'JWT'})+'.'+enc({
      iss:issuer,client_id:expected.client,aud:expected.audience,ns:expected.ns,db:expected.db,ac:'participant',
      sub,email:sub+'@example.invalid',exp:now+seconds,iat:now,jti:randomUUID()
    });
    return body+'.'+sign('RSA-SHA256',Buffer.from(body),privateKey).toString('base64url');
  };
  try {
    const template=await readFile(new URL('../../shared/sql/workspace-template/061-member-identity-guard.surql',import.meta.url),'utf8');
    const access=template.match(/DEFINE ACCESS OVERWRITE participant ON DATABASE TYPE RECORD[\s\S]*?DURATION FOR TOKEN 1h, FOR SESSION NONE;/)?.[0];
    check(access?.includes('<__OIDC_JWKS_URL__>'),'workspace_schema_changed');
    const schema='DEFINE NAMESPACE '+expected.ns+'; USE NS '+expected.ns+'; DEFINE DATABASE '+expected.db+'; USE DB '+expected.db+
      '; DEFINE TABLE user SCHEMALESS PERMISSIONS FOR select WHERE id = $auth.id; DEFINE TABLE qa_wss_expiry_probe SCHEMALESS PERMISSIONS FOR select, create, delete WHERE $auth != NONE; '+
      access.replace('<__OIDC_JWKS_URL__>',issuer+'/jwks.json');
    // root 仅用来建一次性夹具，测量连线都以 RECORD 身份认证。
    let ready=false;
    for(let i=0;i<45;i++) {
      const health=await fetch(new URL('/ready',url),{signal:AbortSignal.timeout(2000)}).catch(()=>null);
      if(health?.ok) {ready=true;break;}
      await new Promise(r=>setTimeout(r,1000));
    }
    check(ready,'fixture_not_ready');
    const init=await fetch(new URL('/sql',url),{method:'POST',headers:{'content-type':'text/plain',accept:'application/json',
      authorization:'Basic '+Buffer.from('root:root').toString('base64')},body:schema});
    console.log("wss-expiry fixture_http="+init.status);const rows=await init.json();
    if(Array.isArray(rows)) for(const [i,row] of rows.entries()) if(row.status!=='OK') {
      const error=String(row.result);
      const category=/conflict/i.test(error)?'conflict':/namespace/i.test(error)?'namespace':/database/i.test(error)?'database':/timed? ?out/i.test(error)?'timeout':'other';
      console.error('wss-expiry fixture_statement='+i+' category='+category);
    }
    check(init.ok && Array.isArray(rows) && rows.length>0 && rows.every(r=>r.status==='OK'),'fixture_setup');
    await prove({endpoint:url.origin.replace('http','ws')+'/rpc',subjectToken:mint(expected.subject,60),
      witnessToken:mint(expected.witness,150),expected,onReady:async()=>{
        disabled.add(expected.subject);
        let denied=false;try{mint(expected.subject,60);}catch(e){denied=e.message==='subject_disabled';}check(denied,'fresh_ticket_not_denied');
      }});
  } finally {jwks.closeAllConnections();await new Promise(resolve=>jwks.close(resolve));}
});
