// Operator's OFFLINE rehearsal. Generates its own synthetic objects, no production input or credentials.
// Usage: MA_HONO_ROOT=/absolute/checkout node paired-drill.mjs /absolute/age /absolute/bundle/index.js
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const here = dirname(fileURLToPath(import.meta.url));
const ma = process.env.MA_HONO_ROOT;
const [age, bundle, ...extra] = process.argv.slice(2);
if (!ma || !isAbsolute(ma) || !age || !isAbsolute(age) || !bundle || !isAbsolute(bundle) || extra.length)
  throw Error('Set MA_HONO_ROOT; give the absolute age executable and local Worker bundle paths.');
const requireMa = createRequire(join(ma, 'package.json'));
const imp = f => import(pathToFileURL(f).href);
const sha = b => createHash('sha256').update(b).digest('hex');
const put = (p, b) => fs.writeFile(p, b, { flag:'wx', mode:0o600 });
process.umask(0o077);
const dir = await fs.mkdtemp(join(tmpdir(), 'idp-pair-'));
const started = Date.now();
let phase="load_modules";
const env = { PATH:process.env.PATH, HOME:dir, TMPDIR:dir, MA_HONO_ROOT:ma, WRANGLER_SEND_METRICS:'false', PYTHONDONTWRITEBYTECODE:'1' };
// Never print child output on failure: it may contain synthetic login or key material.
function child(program, argv, stage, input, reject=false) {
  const r = spawnSync(program, argv, { cwd:dir, env, input, timeout:60000, maxBuffer:32*1024*1024 });
  if (r.error || r.signal || (reject ? r.status !== 1 : r.status !== 0)) throw Error(stage);
  return r.stdout;
}
try {
  const { generateIdentity, identityToRecipient }=await imp(requireMa.resolve('age-encryption'));
  const { createIdentityMaterialExport }=await imp(join(ma,'src/domain/keys/identity-material-export.ts'));
  const { encryptTotpSecret }=await imp(join(ma,'src/adapters/auth/totp/totp-crypto.ts'));
  const { generateTotpSecret }=await imp(join(ma,'src/domain/mfa/totp-service.ts'));
  phase="age_recipient";
  const identity=await generateIdentity(), recipient=await identityToRecipient(identity);
  const identityPath=join(dir,'synthetic.agekey');
  await put(identityPath, identity+'\n');
  phase="synthetic_signer";
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const kid='drill-kid', tenant='tenant-fixture', ref='signing-keys/'+tenant+'/'+kid+'.json';
  const pub={...publicKey.export({format:'jwk'}),kid,alg:'RS256',use:'sig'};
  const priv={...privateKey.export({format:'jwk'}),kid,alg:'RS256'};
  phase="synthetic_factor";
  const key=randomBytes(32), seed=generateTotpSecret();
  const secret=await encryptTotpSecret(seed,key);
  const name='idp-d1-20000101T000000Z.sql.age', archive=join(dir,name);
  child('python3',[join(here,'fixture.py'),dir,'--paired'],'d1_snapshot_and_encrypt',
        JSON.stringify({publicJwk:pub,totpEncrypted:secret,recipient,age}));
  phase="hash_archive";
  const dbHash=sha(await fs.readFile(archive));
  // The R2 adapter is deliberately local. Use the real Worker export code and restore verifier.
  const objects=new Map([[ref,Buffer.from(JSON.stringify(priv))],['totp-encryption-key',key]]);
  const meta = k => { const b=objects.get(k); return b && {size:b.length,etag:sha(b)}; };
  phase="export_materials";
  const material=await createIdentityMaterialExport({recipient,inventory:async()=>({
    has_totp_credentials:true,signing_keys:[{tenant_id:tenant,kid,ref,public_jwk:pub,status:'active',retire_at:null}]
  }),bucket:{head:async k=>meta(k),get:async k=>({ ...meta(k),arrayBuffer:async()=>Uint8Array.from(objects.get(k)).buffer })}})({object:name,sha256:dbHash});
  const materialsFile=join(dir,'materials.age'); await put(materialsFile,material);
  phase="restore_sql";
  const dbFile=join(dir,'restored.sqlite'), db=new DatabaseSync(dbFile);
  const sql=child(age,['--decrypt','--identity',identityPath,archive],'d1_decrypt');
  try { db.exec('PRAGMA foreign_keys=ON; BEGIN;'); db.exec(sql.toString()); db.exec('COMMIT;'); } finally { db.close(); }
  phase="verify_d1";
  const verified=JSON.parse(child('python3',[join(here,'verify.py'),dbFile],'d1_verify',sql));
  assert.equal(verified.ok,true);assert.equal(verified.fk,0);
  const offline=(file,digest,out,negative=false)=>child(process.execPath,
    [join(ma,'scripts/identity-material/restore-local.mjs'),age,identityPath,materialsFile,sha(material),file,digest,dbFile,out],
    'restore_pair',undefined,negative);
  phase="stage_materials";
  const r2=join(dir,'r2'); const r=JSON.parse(offline(archive,dbHash,r2));
  assert.equal(r.public_signatures,'verified');assert.equal(r.totp_rows_authenticated,1);
  phase="reject_wrong_pair";
  const wrongDir=join(dir,'mismatched');await fs.mkdir(wrongDir,{mode:0o700});
  const wrong=join(wrongDir,name);
  await put(wrong,child(age,['-r',recipient],'alternate_d1',sql));
  assert.notEqual(sha(await fs.readFile(wrong)),dbHash);
  offline(wrong,sha(await fs.readFile(wrong)),join(wrongDir,'r2'),true);
  await assert.rejects(fs.access(join(wrongDir,'r2')),{code:'ENOENT'});
  phase="smoke";
  const resultPrefix='synthetic_paired_result=';
  const raw=child(process.execPath,[join(here,'paired-login.cjs'),bundle,r2,ma],
                  'paired_worker_login',JSON.stringify({sql:sql.toString(),seed,publicJwk:pub}));
  const lines=raw.toString().split('\n').filter(l=>l.startsWith(resultPrefix));
  assert.equal(lines.length,1); const login=JSON.parse(lines[0].slice(resultPrefix.length));
  console.log(JSON.stringify({synthetic:true,tables:verified.tables,rows:verified.rows,integrity:verified.integrity,
    foreignKeyErrors:verified.fk,originalSigner:r.public_signatures,originalTotpRows:r.totp_rows_authenticated,
    independentlyValidButWrongArchive:'rejected_before_output',...login,elapsedMs:Date.now()-started}));
} catch(e) {
  // Only print stage labels controlled by this script, not library errors or arbitrary paths.
  const allowed=new Set(['d1_snapshot_and_encrypt','d1_decrypt','d1_verify','restore_pair','alternate_d1','paired_worker_login']);
  console.error('synthetic_pair_failed stage='+(allowed.has(e.message)?e.message:phase));
  process.exitCode=1;
} finally { await fs.rm(dir,{recursive:true,force:true}); }
