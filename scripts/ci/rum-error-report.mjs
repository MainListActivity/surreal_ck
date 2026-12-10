// 固定 UTC 日，先抑制再排名。错误原文、指纹值与资源标识都不对外输出。
import {execFileSync} from 'node:child_process';
import { MIN_PUBLIC_SAMPLES, DAY_MS, closedWindow, countBand } from './public-report-policy.mjs';
const top = process.argv[2] ?? '20';
if (!/^[1-9][0-9]{0,2}$/.test(top) || Number(top)>100) {console.error('status=invalid_input');process.exit(2)}
const [start,end] = closedWindow(DAY_MS);
const sql = `SELECT COUNT(*) AS n FROM rum_error WHERE ts >= ${start} AND ts < ${end} AND syn=0 GROUP BY fp HAVING COUNT(*) >= ${MIN_PUBLIC_SAMPLES} ORDER BY n DESC LIMIT ${Number(top)}`;
try {
  const out=execFileSync('pnpm',['dlx','wrangler@4.135.0','d1','execute','sck-rum','--json','--remote','--command',sql],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
  const [result]=JSON.parse(out);
  if(result.success!==true || !Array.isArray(result.results) || result.results.length>Number(top)) throw Error();
  const bands=result.results.map(r=>countBand(r.n)).filter(band=>band!==null);
  console.log('stage=rum_errors status=ok groups='+bands.length);
  bands.forEach((band,i)=>console.log('rank='+(i+1)+' count='+band));
} catch {console.error('stage=rum_errors status=failed');process.exit(1)}
