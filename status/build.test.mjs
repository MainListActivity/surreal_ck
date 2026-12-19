import test from "node:test";
import assert from "node:assert/strict";
import { render } from "./build.mjs";

const updated = "2026-12-15T02:49:00Z";
const item = {state:"investigating", at:updated, next:"2026-12-15T03:00:00Z", zh:"测试", en:"Test"};
const page = patch => render({updated, notices:[{...item,...patch}]});

test("neutral empty state without runtime dependencies", () => {
  const html = render({updated, notices:[]});
  assert.match(html,/暂无已发布/);
  assert.doesNotMatch(html,/正常|operational|<script|https?:/i);
});
test("escape both languages as text", () => {
  const html = page({zh:"<img onerror=x>", en:"</p><script>&"});
  assert.match(html,/&lt;img/);
  assert.match(html,/&lt;script&gt;&amp;/);
  assert.doesNotMatch(html,/<script|<img/i);
});
test("require shape, valid UTC, bilingual text and a future update", () => {
  for (const p of [{at:"2026-02-30T00:00:00Z"},{state:"constructor"},{en:" "},{zh:null},{next:updated},{extra:"x"},{next:null},{state:"resolved"}])
    assert.throws(()=>page(p));
  assert.throws(()=>render({updated,notices:null}));
  assert.throws(()=>render({updated,notices:[],debug:true}));
});
test("publish and close", () => {
  for (const state of ["monitoring","maintenance","investigating","drill"]) assert.match(page({state}),/Next update/);
  assert.doesNotMatch(page({state:"resolved",next:null}),/Next update/);
});

test("演练有独立标签，不报告服务故障", () => {
  assert.match(page({state:"drill"}), /演练 \/ Drill/);
  assert.doesNotMatch(page({state:"drill"}), /Maintenance|Investigating/);
});
