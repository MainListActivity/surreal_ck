// v2：全部操作带硬超时——v1 无超时导致 connect 挂死丢数据
import { Surreal } from 'surrealdb';
import { readFileSync, appendFileSync } from 'node:fs';
const [tokenfile, logfile, minutesArg] = process.argv.slice(2);
const minutes = Number(minutesArg ?? 45);
const token = readFileSync(tokenfile, 'utf8').trim();
const deadline = Date.now() + minutes * 60_000;
const log = (line) => {
  const stamp = new Date().toISOString();
  appendFileSync(logfile, `${stamp} ${line}\n`);
};
const withTimeout = (p, ms, tag) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error(tag + ' timeout')), ms)),
]);

// 零点（03:41:12Z）后新建立的连接：token 03:13 签发、约 04:13 到期——
// 若连接活过 04:13 即证明已建立连接脱离 access token 寿命存活
const established = new Surreal();
try {
  await withTimeout(established.connect('wss://data.maplayer.top/rpc', {
    authentication: token, namespace: 'main', database: 'ws_tokprobe2',
  }), 10_000, 'connect');
  log('post-disable-established-connect OK');
} catch (e) {
  log('post-disable-established-connect FAIL ' + String(e).slice(0, 140));
}

while (Date.now() < deadline) {
  try {
    await withTimeout(established.query('RETURN 1;'), 8_000, 'query');
    log('established-query OK');
  } catch (e) {
    log('established-query FAIL ' + String(e).slice(0, 140));
  }
  const fresh = new Surreal();
  try {
    await withTimeout(fresh.connect('wss://data.maplayer.top/rpc', {
      authentication: token, namespace: 'main', database: 'ws_tokprobe2',
    }), 10_000, 'connect');
    log('fresh-connect OK');
    await fresh.close().catch(() => {});
  } catch (e) {
    log('fresh-connect FAIL ' + String(e).slice(0, 140));
  }
  await new Promise(r => setTimeout(r, 30_000));
}
log('experiment-end');
process.exit(0);
