// Fixed 24h aggregate; neither messages nor user-supplied paths enter the result.
import {execFileSync} from 'node:child_process';
const top = process.argv[2] ?? '20';
if (!/^[1-9][0-9]{0,2}$/.test(top) || Number(top)>100) {console.error('status=invalid_input');process.exit(2)}
const sql = `SELECT COUNT(*) AS n FROM rum_error WHERE ts > ${Date.now()-86400000} AND syn=0 GROUP BY fp ORDER BY n DESC LIMIT ${Number(top)}`;
try {
  const out=execFileSync('pnpm',['dlx','wrangler@4.135.0','d1','execute','sck-rum','--json','--remote','--command',sql],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
  const [result]=JSON.parse(out);
  if(result.success!==true || !Array.isArray(result.results) || result.results.length>Number(top) || !result.results.every(r=>Number.isSafeInteger(r.n)&&r.n>0)) throw Error();
  console.log('stage=rum_errors status=ok groups='+result.results.length);
  result.results.forEach((r,i)=>console.log('rank='+(i+1)+' count='+r.n));
} catch {console.error('stage=rum_errors status=failed');process.exit(1)}
