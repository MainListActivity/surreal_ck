import assert from "node:assert/strict";
import test from "node:test";
import { batch, checkWindow } from "./onboard-timing.mjs";

test("onboarding excludes backup and reserved job budget in MST across UTC dates", () => {
  for (const utc of ["19:05", "19:30", "20:29"]) {
    assert.throws(() => checkWindow(Date.parse("2027-01-01T" + utc + ":00Z")));
  }
  for (const utc of ["19:04", "20:30", "00:00"]) {
    checkWindow(Date.parse("2027-01-01T" + utc + ":00Z"));
  }
});

test("only a bounded batch of distinct synthetic users at the fixed issuer is accepted", () => {
  const rows = Array.from({length: 8}, (_, i) => ({
    email: "qa-onboard-fixture" + i + "@qa.maplayer.top", pass: "x".repeat(20),
    activationUrl: "https://o.maplayer.top/fixture/" + i,
  }));
  const parse = items => batch(JSON.stringify(items));
  assert.equal(parse(rows).length, 8);
  assert.throws(() => parse([...rows, rows[0]]));
  for (const changes of [{email: rows[1].email}, {email: "invalid@example.org"},
    {activationUrl: rows[1].activationUrl}, {activationUrl: "https://example.org"}]) {
    assert.throws(() => parse([{...rows[0], ...changes}, ...rows.slice(1)]));
  }
});
