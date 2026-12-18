import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { sql, synthetic, render } from "./startup-rum.mjs";

test("D1: separate UTC days, versions, milestones and synthetic rows, interpolate even/singleton", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("cloudflare/rum-schema.sql", "utf8"));
  const insert = db.prepare("INSERT INTO rum_vital(ts,release,metric,path,value,syn,lang,device,network,country) VALUES (?,?,?,?,?,?,'','','','')");
  const a = "a".repeat(40), b = "b".repeat(40);
  for (const v of [40, 10, 30, 20]) insert.run(1,a,"BOOK_HOT","/w/:slug",v,0);
  insert.run(1,b,"BOOK_HOT","/w/:slug",1,0);
  insert.run(1,a,"BOOK_COLD","/w/:slug",2,0);
  insert.run(86400000,a,"BOOK_HOT","/w/:slug",3,0);
  insert.run(1,a,"BOOK_HOT","/w/private",4,0);
  insert.run(1,a,"BOOK_HOT","/w/:slug",500,1);
  const rows = db.prepare(sql).all({1:0,2:86400001});
  assert.deepEqual(rows.map(r => [r.n,r.p50,r.p75,r.p95]), [[1,2,2,2],[4,25,32.5,38.5],[1,1,1,1],[1,3,3,3]]);
  assert.deepEqual(render(rows,false,true), []);
  assert.equal(render(rows,false,false).length,4);
  assert.equal(render(db.prepare(synthetic).all({1:0,2:86400001}),true,true).length,1);
  insert.run(1,a,"BOOK_HOT","/w/private",500,1);
  assert.throws(() => render(db.prepare(synthetic).all({1:0,2:86400001}),true,true));
  db.close();
});
