// 无凭证、无网络。用 SQLite 实际执行报表的 SQL（包括旧数据中的任意路径）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {closedWindow,DAY_MS,HOUR_MS,countBand} from './public-report-policy.mjs';
const sentinel='SYNTHETIC_PRIVATE_PATH';
const resource='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const scripts={vitals:'scripts/rum-report.mjs',errors:'scripts/ci/rum-error-report.mjs',perf:'scripts/ci/api-perf-report.mjs'};
const [day] = closedWindow(DAY_MS), [hour] = closedWindow(HOUR_MS);
const releaseAt=day-HOUR_MS;
// 由假 wrangler 和假 fetch 共同调用；SQL 与参数来自真实 report 入口。
const py=`import json,sqlite3,sys,os
sql,params=(sys.argv[-1],[]) if "--command" in sys.argv else json.load(sys.stdin)
db=sqlite3.connect(':memory:')
db.row_factory=sqlite3.Row
for q,p in json.loads(os.environ["FIXTURES"]): db.execute(q,p)
print(json.dumps([{"success":True,"results":[dict(row) for row in db.execute(sql,params)]}]))
`;
const fakeFetch=`import {spawnSync} from 'node:child_process';
globalThis.fetch=async(url,opt={})=>{
  const ok=x=>({ok:true,json:async()=>({success:true,result:x})});
  if(!opt.body) return ok([{name:'sck-rum',uuid:'${resource}'}]);
  if(process.env.FAIL==='yes') return {ok:false,json:async()=>({success:false,errors:[{message:'${sentinel} ${resource}'}]})};
  const {sql,params}=JSON.parse(opt.body);
  const p=spawnSync('python3',[process.env.DRIVER],{input:JSON.stringify([sql,params]),encoding:'utf8'});
  if(p.status!==0) throw Error("fixture failed");
  return ok(JSON.parse(p.stdout));
};`;
function withCli(kind,args,fixtures,fail=false) {
  const dir=mkdtempSync(join(tmpdir(),'rum-synthetic-'));
  try{
    const driver=join(dir,'driver.py'), pnpm=join(dir,'pnpm'), mock=join(dir,'mock.mjs');
    writeFileSync(driver,py);writeFileSync(mock,fakeFetch);
    writeFileSync(pnpm,fail?'#!/bin/sh\necho "'+resource+' '+sentinel+'" >&2; exit 1':'#!/bin/sh\nexec python3 "$DRIVER" "$@"\n',{mode:0o700});
    const r=spawnSync(process.execPath,['--import',mock,scripts[kind],...args],{encoding:'utf8',env:{
      PATH:dir+':'+process.env.PATH,DRIVER:driver,FIXTURES:JSON.stringify(fixtures),FAIL:fail?'yes':'no',CF_ACCOUNT_ID:'fixture',CF_API_TOKEN:'fixture',
    }});
    assert.doesNotMatch(r.stdout+r.stderr,new RegExp(sentinel+'|'+resource+'|sck-rum'));
    assert.equal(r.status,fail?1:0,r.stderr);
    return r.stdout+r.stderr;
  } finally {rmSync(dir,{recursive:true,force:true})}
}
const copies=(n,sql,params)=>Array.from({length:n},()=>[sql,params]);
test('稳定 UTC 窗口与阈值；范围不区分 5 和 9',()=>{
  assert.deepEqual(closedWindow(DAY_MS,2*DAY_MS+1),closedWindow(DAY_MS,3*DAY_MS-1));
  assert.deepEqual([0,1,4,5,9,10,24,25,99,100].map(countBand),[null,null,null,'5-9','5-9','10-24','10-24','25-99','25-99','100+']);
});
test('vitals: 真实 SQL 将历史未知路径合并；4 行与无数据等价，5 行只发布区间，并拒绝透露稀疏单元',()=>{
  const base=[['create table rum_vital(ts,metric,path,device,value,syn)',[]]];
  const rows=(n,metric='LCP',ts=day+1000)=>copies(n,'insert into rum_vital values(?,?,?,?,?,?)',[ts,metric,'/'+sentinel,'mobile',456,0]);
  const invoke=r=>withCli('vitals',['--hours','24'],[...base,...r]);
  const empty=invoke([]);
  assert.equal(empty,'stage=rum_vitals status=ok groups=0\n');
  assert.equal(invoke(rows(4)),empty);
  const representative=invoke([...rows(4),['insert into rum_vital values(?,?,?,?,?,?)',[day+9000,'LCP','/'+sentinel+'-other','mobile',500,0]]]);
  assert.match(representative,/^stage=rum_vitals status=ok groups=1\ngroup=\d+ device=mobile metric=LCP n=5-9 p75=456\n$/);
  assert.equal(invoke([...rows(5),...rows(4,'CLS'),...rows(9,'FCP',day+DAY_MS+1)]),representative);
  const sixth = ['insert into rum_vital values(?,?,?,?,?,?)',[day+9001,'LCP','/'+sentinel,'mobile',600,0]];
  assert.match(invoke([...rows(4),['insert into rum_vital values(?,?,?,?,?,?)',[day+9000,'LCP','/'+sentinel,'mobile',500,0]],sixth]), /p75=489\n$/);
  assert.equal(withCli('vitals',[],[],true),'stage=rum_vitals status=failed\n');
});
test('errors: SQL HAVING 在 top-N 之前执行，SQL 和回包都不输出稀疏样本/原始指纹',()=>{
  const base=[['create table rum_error(ts,fp,syn)',[]]];
  const rows=(n,key)=>copies(n,'insert into rum_error values(?,?,0)',[day+200,key]);
  const invoke=r=>withCli('errors',['2'],[...base,...r]);
  assert.equal(invoke(rows(4,sentinel)),invoke([]));
  assert.equal(invoke([...rows(4,sentinel),...rows(5,sentinel+'b'),...rows(9,sentinel+'c')]),'stage=rum_errors status=ok groups=2\nrank=1 count=5-9\nrank=2 count=5-9\n');
  assert.equal(withCli('errors',['5'],[],true),'stage=rum_errors status=failed\n');
});
test('API raw: 不公开历史路径、单请求延迟或小组存在，5 行才能输出分组',()=>{
 const base=[['create table api_metrics(ts,route,latency_ms)',[]]];
 const rows=(n,key)=>copies(n,'insert into api_metrics values(?,?,?)',[hour+200,key,123]);
 const invoke=r=>withCli('perf',['--compare-raw'],[...base,...r]);
 assert.equal(invoke(rows(4,sentinel)),invoke([]));
 assert.equal(invoke([...rows(4,sentinel),...rows(5,sentinel+'b')]),'stage=perf_raw status=ok groups=1\ngroup=1 n=5-9 histogram=consistent\n');
 assert.equal(withCli('perf',['--compare-raw'],[],true),'stage=perf_query status=failed\n');
});
test('API 发布前后: 任何一边 <5 都不公开；不可从总数或百分比还原 1 次错误',()=>{
 const bins=Array.from({length:11},(_,i)=>'b'+i);
 const base=[[`create table api_metrics_minute(minute_ts,route,release,count,err4xx,err5xx,${bins.join(',')})`,[]]];
 const row=(t,route,release,n,err)=>[`insert into api_metrics_minute values(${Array(17).fill('?').join(',')})`,[t,route,release,n,0,err,n,...Array(10).fill(0)]];
 const invoke=r=>withCli('perf',['abcdef1'],[...base,...r]);
 const small=[row(releaseAt-100,sentinel,'abcdef0',4,0),row(releaseAt,sentinel,'abcdef1',100,5)];
 assert.equal(invoke(small),invoke([]));
 const dense=[row(releaseAt-100,sentinel+'ok','abcdef0',5,1),row(releaseAt,sentinel+'ok','abcdef1',25,5)];
 const out=invoke(dense);assert.equal(invoke([...small,...dense]),out);
 assert.equal(out,'stage=perf_compare status=ok groups=1\ngroup=1 before_n=5-9 before_p50_p95_p99=10/10/10 before_4xx=suppressed before_5xx=suppressed after_n=25-99 after_p50_p95_p99=10/10/10 after_4xx=suppressed after_5xx=5-9\n');
});
test('公开报表不创建 artifact（没有可缩短的留存期）',()=>{
 for(const file of ['rum-report','api-perf-report','rum-error-report']){
   const yaml=readFileSync(`.github/workflows/${file}.yml`,'utf8');assert.doesNotMatch(yaml,/uses:\s*actions\/upload-artifact|GITHUB_STEP_SUMMARY/);
 }
});
