import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePair, explicitlyExpired } from './wss-expiry.mjs';
const now=Math.floor(Date.now()/1000);
const expected={issuer:'fixture',audience:'fixture-aud',client:'fixture-web',ns:'qa',db:'qa_wss_lab',subject:'sub',witness:'other',maxTtl:3600};
const record={iss:expected.issuer,aud:expected.audience,client_id:expected.client,ns:expected.ns,db:expected.db,ac:'participant',
  iat:now-100,exp:now+120,sub:expected.subject};
const encode=x=>'e30.'+Buffer.from(JSON.stringify(x)).toString('base64url')+'.c2ln';
const witness=encode({...record,sub:expected.witness,exp:now+240});
test('对照必须独立且活得够久，原票不得超过目标寿命',()=>{
  assert.equal(validatePair(encode(record),witness,expected),record.exp);
  for(const bad of [{exp:now+3601},{exp:now+3},{db:'_system'},{ac:'admin'},{sub:'other'},{aud:'different'},{client_id:'different'}]) {
    assert.throws(()=>validatePair(encode({...record,...bad}),witness,expected));
  }
  assert.throws(()=>validatePair(encode(record),encode({...record,sub:'other'}),expected));
});
test('只有明确认证过期才通过，不能把断网、空读或权限拒绝当作到期',()=>{
  assert.equal(explicitlyExpired({result:[{status:'ERR',result:'The session has expired'}]}),true);
  for(const r of [{error:{message:'deadline exceeded'}},{error:{message:'permission denied'}},{result:[{status:'OK',result:[]}]}]) assert.equal(explicitlyExpired(r),false);
});

import { production } from './wss-expiry-production.mjs';
const prodEnv={GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REF:'refs/heads/main',QA_ENABLE_WRITE:'true',
  GITHUB_REPOSITORY:'MainListActivity/surreal_ck',GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',QA_EXPIRY_REVIEWER_ID:'1234',
  QA_EXPIRY_AUDIENCE:'fixture-aud',QA_EXPIRY_WEB_CLIENT_ID:'fixture',QA_EXPIRY_NS:'test',QA_EXPIRY_DB:'qa_wss_lab',
  QA_EXPIRY_SUBJECT:'a',QA_EXPIRY_WITNESS:'b',QA_APPROVALS_TOKEN:'synthetic-only'};
test('未主动派发、非 main、未选写、缺配置、不专用的库均零网络零探针',async()=>{
  for(const changes of [{GITHUB_EVENT_NAME:'pull_request'},{GITHUB_REF:'refs/tags/main'},{QA_ENABLE_WRITE:'false'},
    {QA_EXPIRY_REVIEWER_ID:''},{QA_EXPIRY_DB:'ordinary'}]) {
    let calls=0;
    await assert.rejects(production({...prodEnv,...changes},()=>{calls++;},()=>{calls++;}));
    assert.equal(calls,0);
  }
});
test('GitHub 自动创建/未保护的审批环境不允许发起任何 WSS 请求',async()=>{
  let probes=0;
  await assert.rejects(production(prodEnv,async()=>Response.json({name:'wss-expiry-disable-ack',protection_rules:[]}),()=>{probes++;}),/blocked_unprotected_ack/);
  assert.equal(probes,0);
});
