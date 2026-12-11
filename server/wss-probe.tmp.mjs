// WSS 长连接存活实测：禁用前建立连接，禁用后每 30s 探测——
// A) 已建立连接查询是否继续成功  B) 同 token 新建连接是否还能认证
// node wss-probe.mjs <tokenfile> <logfile> [minutes]
import { Surreal } from 'surrealdb';
import { readFileSync, appendFileSync } from 'node:fs';
const [tokenfile, logfile, minutesArg] = process.argv.slice(2);
const minutes = Number(minutesArg ?? 75);
const token = readFileSync(tokenfile, 'utf8').trim();
const started = new Date();
const deadline = started.getTime() + minutes * 60_000;
const log = (line) => {
  const stamp = new Date().toISOString();
  appendFileSync(logfile, `${stamp} ${line}\n`);
  console.log(stamp, line);
};

const established = new Surreal();
try {
  await established.connect('wss://data.maplayer.top/rpc', {
    authentication: token,
    namespace: 'main',
    database: 'ws_tokprobe2',
  });
  log('established-connect OK');
} catch (e) {
  log('established-connect FAIL ' + String(e).slice(0, 120));
  process.exit(1);
}

while (Date.now() < deadline) {
  // A) 已建立连接
  try {
    await established.query('SELECT count() FROM system_user_index GROUP ALL LIMIT 1;').catch(() => established.query('RETURN 1;'));
    log('established-query OK');
  } catch (e) {
    log('established-query FAIL ' + String(e).slice(0, 140));
  }
  // B) 同 token 新建连接
  const fresh = new Surreal();
  try {
    await fresh.connect('wss://data.maplayer.top/rpc', {
      authentication: token,
      namespace: 'main',
      database: 'ws_tokprobe2',
    });
    log('fresh-connect OK');
    await fresh.close().catch(() => {});
  } catch (e) {
    log('fresh-connect FAIL ' + String(e).slice(0, 140));
  }
  await new Promise(r => setTimeout(r, 30_000));
}
log('experiment-end');
process.exit(0);
