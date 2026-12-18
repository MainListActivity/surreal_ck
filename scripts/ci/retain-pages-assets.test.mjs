import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retain, trustedRuns, mergeAssets } from "./retain-pages-assets.mjs";

const repo = "owner/app";
const now = Date.now();
const run = {
  path: ".github/workflows/deploy-production.yml", event: "workflow_run", conclusion: "success", head_branch: "main",
  repository: { full_name: repo }, head_repository: { full_name: repo }, id: 11, run_attempt: 2, created_at: new Date(now).toISOString(),
};
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "test-app-chunks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("only main production successes in the last day, at most eight", () => {
  const variants = [{ path: "fake" }, { event: "pull_request" }, { conclusion: "failure" }, { head_branch: "other" },
    { head_repository: { full_name: "fork/app" } }, { created_at: new Date(now - 86400001).toISOString() }];
  assert.deepEqual(trustedRuns(variants.map(v => ({ ...run, ...v })), repo, now), []);
  assert.equal(trustedRuns(Array(10).fill(run), repo, now).length, 8);
});

test("restore JS and CSS from the exact successful attempt, leave current entry intact", t => {
  const target = temp(t);
  writeFileSync(join(target, "main-12345678.js"), "new");
  const calls = [];
  retain(target, repo, (...args) => {
    calls.push(args.slice(0, 7));
    if (args[0] === "run") {
      const dir = args.at(-1);
      writeFileSync(join(dir, "FieldsModal-Blv19PBW.js"), "old");
      writeFileSync(join(dir, "Editor-c3Db-9_x.css"), "old");
    } else if (args[1].endsWith("/artifacts")) return JSON.stringify({ artifacts: [{ name: "app-chunks-2" }] });
    else return JSON.stringify({ workflow_runs: [run, { ...run, head_branch: "other" }] });
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], ["run", "download", "11", "--repo", repo, "--name", "app-chunks-2"]);
  assert.equal(readFileSync(join(target, "main-12345678.js"), "utf8"), "new");
  assert.equal(readFileSync(join(target, "FieldsModal-Blv19PBW.js"), "utf8"), "old");
  assert.equal(readFileSync(join(target, "Editor-c3Db-9_x.css"), "utf8"), "old");
});

test("no overwrite or partial import of conflicting, mutable or non-browser files", t => {
  const target = temp(t);
  writeFileSync(join(target,"main-12345678.js"), "new");
  for (const unsafe of ["main-12345678.js", "_worker.js", "_redirects", "index.html", "source-12345678.js.map", "bundle.js"]) {
    const old = temp(t);
    writeFileSync(join(old, "a-12345678.js"), "lazy");
    writeFileSync(join(old, unsafe), "old");
    assert.throws(() => mergeAssets(old, target));
    assert.equal(existsSync(join(target, "a-12345678.js")), false);
    assert.equal(readFileSync(join(target,"main-12345678.js"), "utf8"), "new");
  }
});
