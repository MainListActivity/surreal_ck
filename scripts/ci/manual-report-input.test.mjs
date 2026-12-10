import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
for(const [kind,good,bad] of [
 ['preflight',['release/candidate'],['refs/bad ref']],
 ['perf',['abcdef1','true','false'],['--compare-raw','true','false']],
 ['rum',['24'],['23']],['errors',['20'],['2.1']],
]) test(kind+' validates before authenticated commands',()=>{
 const run=(a)=>spawnSync(process.execPath,['scripts/ci/manual-report-input.mjs',kind,...a]);
 assert.equal(run(good).status,0);assert.equal(run(bad).status,2);
});
test('RUM public success and failure exclude fixture values',()=>{
 const dir=mkdtempSync(join(tmpdir(),'rum-dispatch-'));try{
 const file=join(dir,'pnpm'), sentinel='synthetic-private-field';
 for(const fail of [false,true]){
 writeFileSync(file,fail?'#!/bin/sh\necho '+sentinel+' >&2; exit 1':'#!/bin/sh\nprintf \'%s\\n\' \'[{"success":true,"results":[{"n":7,"msg":"'+sentinel+'"}]}]\'\n',{mode:0o700});
 const r=spawnSync(process.execPath,['scripts/ci/rum-error-report.mjs','20'],{env:{PATH:dir},encoding:'utf8'});
 assert.equal(r.status,fail?1:0);assert.doesNotMatch(r.stdout+r.stderr,new RegExp(sentinel));assert.match(r.stdout+r.stderr,fail?/status=failed/:/rank=1 count=5-9/);
 }
 }finally{rmSync(dir,{recursive:true,force:true})}
});
