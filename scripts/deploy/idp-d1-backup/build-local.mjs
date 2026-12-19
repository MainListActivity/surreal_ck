// Bundle actual ma_hono sources for local Workerd, without reading a production wrangler config.
import {mkdtempSync,mkdirSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {isAbsolute,join} from 'node:path';
import {tmpdir} from 'node:os';
const ma=process.env.MA_HONO_ROOT, [out,...extra]=process.argv.slice(2);
if (!ma || !isAbsolute(ma) || extra.length || !out || !isAbsolute(out)) throw Error('absolute checkout and new output directory required');
process.umask(0o077);
mkdirSync(out,{recursive:false,mode:0o700});
const tmp=mkdtempSync(join(tmpdir(),'synthetic-idp-build-'));
try {
  const config=join(tmp,'wrangler.json');
  writeFileSync(config,JSON.stringify({name:'synthetic-idp-offline',workers_dev:false,main:join(ma,'src/index.ts'),
    compatibility_date:'2026-03-21'}),{mode:0o600,flag:'wx'});
  const r=spawnSync(join(ma,'node_modules/.bin/wrangler'),['deploy','--dry-run','--config',config,'--outdir',out],
    {cwd:tmp,timeout:90000,env:{HOME:tmp,TMPDIR:tmp,PATH:process.env.PATH,CI:'1',WRANGLER_SEND_METRICS:'false'},
     stdio:['ignore','ignore','ignore']});
  if (r.error || r.status!==0 || !statSync(join(out,'index.js')).isFile()) throw Error('synthetic_bundle_failed');
} finally {rmSync(tmp,{recursive:true,force:true});}
