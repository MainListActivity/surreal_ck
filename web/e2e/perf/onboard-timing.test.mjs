import assert from "node:assert/strict";
import test from "node:test";
import { batch, checkWindow, runScenarios } from "./onboard-timing.mjs";

test("onboarding excludes backup and reserved job budget in MST across UTC dates", () => {
  for (const utc of ["19:05", "19:30", "20:29"]) {
    assert.throws(() => checkWindow(Date.parse("2027-01-01T" + utc + ":00Z")));
  }
  for (const utc of ["19:04", "20:30", "00:00"]) {
    checkWindow(Date.parse("2027-01-01T" + utc + ":00Z"));
  }
});

test("only a bounded batch of distinct synthetic users at the fixed issuer is accepted", () => {
  const rows = Array.from({length: 9}, (_, i) => ({
    email: "qa-onboard-fixture" + i + "@qa.maplayer.top", pass: "x".repeat(20),
    activationUrl: "https://o.maplayer.top/fixture/" + i,
  }));
  const parse = items => batch(JSON.stringify(items));
  assert.equal(parse(rows).length, 9);
  assert.equal(parse(rows.slice(0, 2)).length, 2);
  assert.throws(() => parse([rows[0], rows[0]]));
  assert.throws(() => parse(rows.slice(0, 1)));
  assert.throws(() => parse(rows.slice(1)));
  assert.throws(() => parse([...rows, rows[0]]));
  for (const changes of [{email: rows[1].email}, {email: "invalid@example.org"},
    {activationUrl: rows[1].activationUrl}, {activationUrl: "https://example.org"}]) {
    assert.throws(() => parse([{...rows[0], ...changes}, ...rows.slice(1)]));
  }
});

test("five completed singles then two isolated pairs synchronize login and submission", async () => {
  const events = [];
  await runScenarios(Array(9).fill(null), async (_, i, sync) => {
    events.push("open" + i);
    await sync.login();
    events.push("login" + i);
    await sync.submit();
    events.push("submit" + i);
    await Promise.resolve();
    events.push("close" + i);
  });
  const expected = [];
  for (const ids of [[1], [2], [3], [4], [5], [6, 7], [8, 9]]) {
    for (const stage of ["open", "login", "submit", "close"]) {
      for (const i of ids) expected.push(stage + i);
    }
  }
  assert.deepEqual(events, expected);
});

test("failure releases a waiting partner and blocks the next group", async () => {
  for (const stage of ["login", "submit"]) {
    const started = [];
    await assert.rejects(runScenarios(Array(9).fill(null), async (_, i, sync) => {
      started.push(i);
      for (const name of ["login", "submit"]) {
        if (i === 7 && stage === name) throw new Error("fixture");
        await sync[name]();
      }
    }));
    assert.deepEqual(started, [1, 2, 3, 4, 5, 6, 7]);
  }
});

test("two fresh users complete sequentially for the refill check", async () => {
  const events = [];
  await runScenarios([1, 2], async (_, i, sync) => {
    events.push(i);
    await sync.login();
    await sync.submit();
    events.push(-i);
  });
  assert.deepEqual(events, [1, -1, 2, -2]);
});
