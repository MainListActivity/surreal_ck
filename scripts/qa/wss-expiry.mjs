// 仅限专用合成数据库。无自动续期、重连、原始错误/票据/帧输出。
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
export class CheckError extends Error {}
export function check(ok, category) { if (!ok) throw new CheckError(category); }
export async function guarded(fn) {
  try { await fn(); } catch (err) {
    console.error('wss-expiry status=failed category=' +
      (err instanceof CheckError && /^[a-z_]{1,64}$/.test(err.message) ? err.message : 'unexpected'));
    process.exitCode = 1;
  }
}
export function claims(token) {
  const parts = token.split('.');
  check(parts.length === 3 && parts.every(p => /^[A-Za-z0-9_-]+$/.test(p)), 'token_shape');
  return JSON.parse(Buffer.from(parts[1], 'base64url'));
}
export function validatePair(subject, witness, expected) {
  const [a,b] = [subject,witness].map(claims);
  const now = Date.now()/1000;
  for (const c of [a,b]) {
    check(c.iss === expected.issuer && c.client_id === expected.client && c.aud === expected.audience, 'wrong_client');
    check(c.ns === expected.ns && c.db === expected.db && c.ac === 'participant', 'wrong_workspace');
    check(Number.isSafeInteger(c.iat) && Number.isSafeInteger(c.exp) && c.iat <= now+2 && c.exp > now, 'invalid_time');
  }
  check(a.sub === expected.subject && b.sub === expected.witness && a.sub !== b.sub, 'wrong_subject');
  check(a.exp-a.iat > 0 && a.exp-a.iat <= expected.maxTtl, 'lifetime_exceeded');
  check(a.exp-now >= 8 && b.exp-a.exp >= 15, 'insufficient_time');
  return a.exp;
}
const timeout = 6000;
export async function connect(endpoint) {
  const socket = new WebSocket(endpoint, 'json');
  const pending = new Map(), notices = [];
  const ready = new Promise((resolve,reject) => {
    const t=setTimeout(()=>{socket.close();reject(new CheckError('connect_timeout'));},timeout);
    socket.addEventListener('open',()=>{clearTimeout(t);resolve();},{once:true});
    socket.addEventListener('error',()=>{clearTimeout(t);reject(new CheckError('connect_error'));},{once:true});
  });
  let protocolError = false;
  socket.addEventListener('message',({data})=>{
    try {
      const msg=JSON.parse(data);
      if (msg.id != null) { pending.get(msg.id)?.(msg); return; }
      if (msg.result?.action && msg.result?.id) notices.push(msg.result);
    } catch { protocolError = true; }
  });
  await ready;
  const rpc = (method,params) => new Promise((resolve,reject)=>{
    check(!protocolError,'protocol_error');
    check(socket.readyState === WebSocket.OPEN,'socket_unavailable');
    const id=randomUUID();
    const t=setTimeout(()=>{pending.delete(id);reject(new CheckError('rpc_timeout'));},timeout);
    pending.set(id, msg=>{clearTimeout(t);pending.delete(id);resolve(msg);});
    socket.send(JSON.stringify({id,method,params}));
  });
  const ok=async(method,params)=>{
    const r=await rpc(method,params);
    check(!r.error && 'result' in r,'rpc_failed');
    return r.result;
  };
  const query=async(sql,vars={})=>{
    const res=await ok('query',[sql,vars]);
    check(Array.isArray(res) && res.length === 1 && res[0].status === 'OK','query_failed');
    return res[0].result;
  };
  const seen=(live,marker)=>notices.some(n=>n.id===live && n.action==='CREATE' && n.result?.marker===marker);
  const observe=async(live,marker)=>{
    const end=Date.now()+timeout;
    while(!seen(live,marker) && Date.now()<end) await wait(40);
    check(seen(live,marker),'witness_not_observed');
  };
  return {rpc,ok,query,observe,seen,healthy:()=>!protocolError && socket.readyState===WebSocket.OPEN,close:()=>socket.close()};
}
export function explicitlyExpired(response) {
  const errors=response.error ? [response.error.message] :
    (Array.isArray(response.result) && response.result.length === 1 && response.result[0].status==='ERR' ? [response.result[0].result] : []);
  return errors.some(e=>typeof e==='string' && /(?:token|session|authentication).{0,40}expir|expir.{0,35}(?:token|session|authentication)/i.test(e));
}
const insert='CREATE ONLY qa_wss_expiry_probe CONTENT { marker: $marker };';
const read='SELECT VALUE marker FROM qa_wss_expiry_probe WHERE marker = $marker;';
export async function prove({endpoint,subjectToken,witnessToken,expected,onReady}) {
  const exp=validatePair(subjectToken,witnessToken,expected);
  const subject=await connect(endpoint); let witness;
  const tag=randomUUID(), pre=tag+'-before', post=tag+'-after', rejected=tag+'-denied';
  let wrote=false, failed=false, failure, cleanupFailed=false, heartbeat, heartbeatFailed=false;
  try {
    witness=await connect(endpoint);
    for(const [s,t] of [[subject,subjectToken],[witness,witnessToken]]) {
      await s.ok('use',[expected.ns,expected.db]); await s.ok('authenticate',[t]);
    }
    const live='LIVE SELECT * FROM qa_wss_expiry_probe;';
    const [oldSub,observer]=await Promise.all([subject.query(live),witness.query(live)]);
    check(typeof oldSub==='string' && typeof observer==='string','live_setup');
    wrote=true; // 即使写入 ACK 丢失，仍仅清本轮三个标记。
    await subject.query(insert,{marker:pre});
    check((await subject.query(read,{marker:pre}))[0]===pre,'baseline_read');
    await Promise.all([subject.observe(oldSub,pre),witness.observe(observer,pre)]);
    // 生产票的剩余时间可能超过边缘空闲超时；ping 不认证、不换连接，也不挪动 exp。
    // 仅在到期前发送，避免跨到期边界的心跳影响判据。
    heartbeat=setInterval(()=>{
      if(Date.now()+timeout+1000>=exp*1000) return;
      Promise.all([subject.ok('ping',[]),witness.ok('ping',[])]).catch(()=>{heartbeatFailed=true;});
    },15000);
    // 在认证及到期前阳性对照后，才允许专用主体由宿主停用；不得换票。
    await onReady(exp);
    check(Date.now()<exp*1000,'disabled_too_late');
    console.log('wss-expiry phase=before status=ok');
    await wait(Math.max(0,exp*1000+1100-Date.now()));
    clearInterval(heartbeat);
    check(!heartbeatFailed,'heartbeat_failed');
    // 单纯断网或连接关闭无法证明权限拒绝，按不确定失败，不能把超时算绿。
    for(const [sql,marker] of [[read,pre],[insert,rejected]]) {
      const res=await subject.rpc('query',[sql,{marker}]);
      check(explicitlyExpired(res),'no_explicit_expiry');
    }
    console.log('wss-expiry phase=denial status=ok observed_after_exp_ms='+Math.max(0,Date.now()-exp*1000));
    await witness.query(insert,{marker:post});
    await witness.observe(observer,post);
    await wait(3000);
    check(!subject.seen(oldSub,post),'live_after_expiry');
    check(subject.healthy() && witness.healthy(),'transport_unhealthy');
    check((await witness.query(read,{marker:rejected})).length===0,'denied_write_visible');
    console.log('wss-expiry phase=live_witness status=ok');
  } catch(err) {failed=true;failure=err;} finally {
    clearInterval(heartbeat);
    try {
      if(wrote) {
        const vars={markers:[pre,post,rejected]};
        await witness.query('DELETE qa_wss_expiry_probe WHERE marker IN $markers;',vars);
        const residual=await witness.query('SELECT VALUE marker FROM qa_wss_expiry_probe WHERE marker IN $markers;',vars);
        check(Array.isArray(residual) && !residual.length,'cleanup_failed');
      }
    } catch {
      console.error('wss-expiry phase=cleanup status=failed');
      cleanupFailed=true;
    } finally {subject.close(); witness?.close();}
  }
  if(failed) throw failure;
  check(!cleanupFailed,'cleanup_failed');
  console.log('wss-expiry phase=cleanup status=ok');
}
