// 生产手动验收：无 IdP 管理令牌。停用和拒签由指定操作者签认；原 WSS 行为由本程序观察。
import {pathToFileURL} from 'node:url';
import {randomBytes} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {check, guarded, prove} from './wss-expiry.mjs';
const ackEnvironment='wss-expiry-disable-ack';
export async function production(env=process.env, get=fetch, probe=prove) {
  function required(key) {check(typeof env[key]==='string' && env[key].length>0,'blocked_missing_configuration');return env[key];}
  check(env.GITHUB_EVENT_NAME==='workflow_dispatch' && env.GITHUB_REF==='refs/heads/main' && env.QA_ENABLE_WRITE==='true','blocked_not_armed');
  check(env.GITHUB_REPOSITORY==='MainListActivity/surreal_ck','blocked_untrusted_repository');
  const run=required('GITHUB_RUN_ID'), attempt=required('GITHUB_RUN_ATTEMPT'), reviewer=required('QA_EXPIRY_REVIEWER_ID');
  check([run,attempt,reviewer].every(v=>/^\d{1,20}$/.test(v)),'blocked_invalid_configuration');
  const expected={issuer:'https://o.maplayer.top/t/ck',audience:required('QA_EXPIRY_AUDIENCE'),
    client:required('QA_EXPIRY_WEB_CLIENT_ID'),ns:required('QA_EXPIRY_NS'),db:required('QA_EXPIRY_DB'),
    subject:required('QA_EXPIRY_SUBJECT'),witness:required('QA_EXPIRY_WITNESS'),maxTtl:3600};
  check(/^(?:ws_)?qa_wss_[a-z0-9_]{1,42}$/.test(expected.db),'blocked_not_synthetic_workspace');
  check(!['_system','company','internal_knowledge'].includes(expected.ns),'blocked_invalid_namespace');
  const repo=env.GITHUB_REPOSITORY;
  const url='https://api.github.com/repos/'+repo+'/actions/runs/'+run+'/approvals';
  const api=required('QA_APPROVALS_TOKEN');
  async function githubGet(endpoint) {
    const r=await get(endpoint,{headers:{accept:'application/vnd.github+json',authorization:'Bearer '+api,'X-GitHub-Api-Version':'2022-11-28'},
      signal:AbortSignal.timeout(6000),redirect:'error',cache:'no-store'});
    check(r.ok,'blocked_approval_unavailable');return r.json();
  }
  async function approvals() {
    const rows=await githubGet(url);check(Array.isArray(rows),'approval_shape');return rows;
  }
  // 未配置的环境可能由 GitHub 自动创建，不能因此触发任何探针写入。
  const prefix='https://api.github.com/repos/'+repo+'/environments/';
  const protection=await githubGet(prefix+ackEnvironment);
  check(protection.name===ackEnvironment && protection.protection_rules?.some(rule=>
    rule.type==='required_reviewers' && rule.reviewers?.some(r=>r.type==='User' && String(r.reviewer?.id)===reviewer)
  ),'blocked_unprotected_ack');
  const production=await githubGet(prefix+'production');
  check(production.name==='production' && production.deployment_branch_policy?.custom_branch_policies===true,'blocked_unprotected_main');
  const branches=await githubGet(prefix+'production/deployment-branch-policies');
  check(branches.total_count===1 && branches.branch_policies?.length===1 &&
    branches.branch_policies[0].name==='main' && branches.branch_policies[0].type==='branch','blocked_unprotected_main');
  const before=await approvals();
  check(!before.some(r=>(r.environments??[]).some(e=>e.name===ackEnvironment) && r.state==='approved'),'blocked_premature_approval');
  await probe({endpoint:'wss://data.maplayer.top/rpc',subjectToken:required('QA_EXPIRY_SUBJECT_TICKET'),
    witnessToken:required('QA_EXPIRY_WITNESS_TICKET'),expected,onReady:async(exp)=>{
      const nonce=randomBytes(16).toString('hex');
      const requiredComment='wss-expiry disabled-and-fresh-ticket-denied '+run+'.'+attempt+' '+nonce;
      console.log('wss-expiry phase=awaiting_owner_disable');
      // 一次性关联挑战不是凭据；只接受 GitHub 已认证的指定复核者。
      console.log('approval-comment: '+requiredComment);
      const deadline=Math.min(Date.now()+300000,exp*1000-2000);
      while(Date.now()<deadline) {
        const rows=await approvals();
        if(rows.some(r=>r.state==='approved' && String(r.user?.id)===reviewer &&
          r.comment===requiredComment && r.environments?.some(e=>e.name===ackEnvironment))) {
          console.log('wss-expiry idp_evidence=owner_attested');return;
        }
        await wait(2000);
      }
      check(false,'blocked_disable_unconfirmed');
    }});
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await guarded(()=>production());
