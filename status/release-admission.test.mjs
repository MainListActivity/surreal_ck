import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const script=fileURLToPath(new URL("release-admission.sh", import.meta.url));
const repo="MainListActivity/surreal_ck", a="a".repeat(40), b="b".repeat(40), c="c".repeat(40);
function run(mode, extra={}) {
  const d=mkdtempSync(join(tmpdir(),"status-gate-"));
  try {
    const out=join(d,"out");
    writeFileSync(out,"");
    // 仅本测试的 PATH 使用假 gh；无网络，无凭据。
    writeFileSync(join(d,"gh"),`#!/usr/bin/env node
const p=process.argv[3], e=process.env;
if(p.endsWith('/branches/main')) console.log(e.HEAD);
else if(p.includes('/contents')) console.log(p.includes('?ref='+e.HEAD) && !p.includes('contents/') ? e.HEAD_INPUT : e.ORIG_INPUT);
else if(p.includes('actions/workflows')) console.log(JSON.stringify({workflow_runs:[{
head_sha:e.HEAD,head_repository:{full_name:e.REPO},event:e.INNER_EVENT,head_branch:'main',path:'.github/workflows/quality-gate.yml',
status:'completed',conclusion:e.CONCLUSION}]}));
else process.exit(8);
`,{mode:0o755});
    const r=spawnSync("bash",[script,mode],{encoding:"utf8",timeout:5000,env:{
      PATH:d+":"+process.env.PATH, GITHUB_REPOSITORY:repo,GITHUB_REF:"refs/heads/main",GITHUB_EVENT_NAME:"push",
      GITHUB_SHA:a,CERTIFIED_SHA:a,GITHUB_OUTPUT:out,HEAD:a,HEAD_INPUT:c,ORIG_INPUT:c,INNER_EVENT:"push",REPO:repo,CONCLUSION:"success",...extra}});
    return {status:r.status,out:readFileSync(out,"utf8"),log:r.stdout};
  } finally {rmSync(d,{recursive:true,force:true});}
}
test("只认已成功的同仓 main push 精确质量门",()=>{
  assert.equal(run("wait").out,"sha="+a+"\n");
  for(const patch of [{INNER_EVENT:"pull_request"},{REPO:"example/fork"},{CONCLUSION:"failure"},{GITHUB_REF:"refs/heads/topic"}]){
    const r=run("wait",patch);assert.notEqual(r.status,0);assert.equal(r.out,"");
  }
});
test("更新的主干必须自身通过，且公告和发布输入相同才能接棒",()=>{
  const ok=run("wait",{HEAD:b});assert.equal(ok.status,0);assert.equal(ok.out,"sha="+b+"\n");
  const other=run("wait",{HEAD:b,HEAD_INPUT:"d".repeat(40)});assert.equal(other.status,0);assert.equal(other.out,"");assert.match(other.log,/superseded/);
  assert.notEqual(run("wait",{HEAD:b,CONCLUSION:"failure"}).status,0);
});
test("上传前再次拒绝旧公告；GitHub 缺失指纹不会被当作相同",()=>{
  assert.equal(run("confirm",{HEAD:b}).out,"current=true\n");
  assert.equal(run("confirm",{HEAD:b,HEAD_INPUT:"e".repeat(40)}).out,"current=false\n");
  const invalid=run("confirm",{HEAD:b,HEAD_INPUT:""});assert.notEqual(invalid.status,0);assert.equal(invalid.out,"");
});
