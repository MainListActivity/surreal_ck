import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MANIFEST_FILE, MAX_LEGACY_RUNS, RETENTION_MS,
  mergeAssets, retain, seedCurrentBuild, trustedRuns, writeArchive,
} from "./retain-pages-assets.mjs";

const repo = "owner/app";
const now = Date.UTC(2026, 11, 20, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
const run = {
  path: ".github/workflows/deploy-production.yml", event: "workflow_run", conclusion: "success", head_branch: "main",
  repository: { full_name: repo }, head_repository: { full_name: repo }, id: 11, run_attempt: 2,
  created_at: new Date(now - HOUR).toISOString(),
};

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "test-app-chunks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("only main production successes in the last 72h, newest first, bounded", () => {
  const variants = [
    { path: "fake" }, { event: "pull_request" }, { conclusion: "failure" }, { head_branch: "other" },
    { head_repository: { full_name: "fork/app" } },
    { created_at: new Date(now - RETENTION_MS - 1).toISOString() },
  ];
  assert.deepEqual(trustedRuns(variants.map(v => ({ ...run, ...v })), repo, now), []);

  // 71h old is retained; 73h old is excluded.
  const kept = trustedRuns([
    { ...run, id: 1, created_at: new Date(now - 71 * HOUR).toISOString() },
    { ...run, id: 2, created_at: new Date(now - 2 * HOUR).toISOString() },
    { ...run, id: 3, created_at: new Date(now - 73 * HOUR).toISOString() },
  ], repo, now);
  assert.deepEqual(kept.map(r => r.id), [2, 1]);

  assert.equal(trustedRuns(Array.from({ length: MAX_LEGACY_RUNS + 5 }, (_, i) => ({ ...run, id: i + 1 })), repo, now).length, MAX_LEGACY_RUNS);
});

test("restore JS and CSS from legacy attempt without manifest, leave current entry intact", t => {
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
  }, { now });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], ["run", "download", "11", "--repo", repo, "--name", "app-chunks-2"]);
  assert.equal(readFileSync(join(target, "main-12345678.js"), "utf8"), "new");
  assert.equal(readFileSync(join(target, "FieldsModal-Blv19PBW.js"), "utf8"), "old");
  assert.equal(readFileSync(join(target, "Editor-c3Db-9_x.css"), "utf8"), "old");
  assert.equal(existsSync(join(target, MANIFEST_FILE)), false);
});

test("rolling manifest stops after newest manifest run, expires >72h chunks, preserves timestamps", t => {
  const target = temp(t);
  writeFileSync(join(target, "main-new11111.js"), "new");
  const olderRun = { ...run, id: 10, run_attempt: 1, created_at: new Date(now - 5 * HOUR).toISOString() };
  let downloaded = 0;

  const { added, expired, timestamps } = retain(target, repo, (...args) => {
    if (args[0] === "run") {
      downloaded++;
      const dir = args.at(-1);
      writeFileSync(join(dir, "Recent-aaaaaaaa.js"), "recent-60h");
      writeFileSync(join(dir, "Expired-bbbbbbbb.js"), "expired-73h");
      writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify({
        version: 1,
        files: {
          "Recent-aaaaaaaa.js": now - 60 * HOUR,
          "Expired-bbbbbbbb.js": now - 73 * HOUR,
        },
      }));
    } else if (args[1].endsWith("/artifacts")) {
      return JSON.stringify({ artifacts: [{ name: "app-chunks-2" }, { name: "app-chunks-1" }] });
    } else {
      return JSON.stringify({ workflow_runs: [run, olderRun] });
    }
  }, { now });

  assert.equal(downloaded, 1);
  assert.equal(added, 1);
  assert.equal(expired, 1);
  assert.equal(existsSync(join(target, "Recent-aaaaaaaa.js")), true);
  assert.equal(existsSync(join(target, "Expired-bbbbbbbb.js")), false);
  assert.equal(existsSync(join(target, MANIFEST_FILE)), false);

  const archiveDir = temp(t);
  const count = writeArchive(target, archiveDir, timestamps, now);
  assert.equal(count, 2);
  const manifest = JSON.parse(readFileSync(join(archiveDir, MANIFEST_FILE), "utf8"));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.files["main-new11111.js"], now);
  assert.equal(manifest.files["Recent-aaaaaaaa.js"], now - 60 * HOUR);
  assert.equal("Expired-bbbbbbbb.js" in manifest.files, false);
});

test("file count cap and total byte cap evict oldest inherited chunks first", t => {
  const target = temp(t);
  const src = temp(t);
  writeFileSync(join(target, "main-00000000.js"), "1234567890"); // 10 bytes
  writeFileSync(join(src, "Oldest-11111111.js"), "1234567890"); // 10 bytes, 50h old
  writeFileSync(join(src, "Middle-22222222.js"), "1234567890"); // 10 bytes, 20h old
  writeFileSync(join(src, "Newest-33333333.js"), "1234567890"); // 10 bytes, 2h old
  writeFileSync(join(src, MANIFEST_FILE), JSON.stringify({
    version: 1,
    files: {
      "Oldest-11111111.js": now - 50 * HOUR,
      "Middle-22222222.js": now - 20 * HOUR,
      "Newest-33333333.js": now - 2 * HOUR,
    },
  }));

  const timestamps = seedCurrentBuild(target, now);
  const resCount = mergeAssets(src, target, { now, maxFiles: 3, maxBytes: 1000, timestamps });
  assert.equal(resCount.added, 2);
  assert.equal(resCount.evictedByCap, 1);
  assert.equal(existsSync(join(target, "Newest-33333333.js")), true);
  assert.equal(existsSync(join(target, "Middle-22222222.js")), true);
  assert.equal(existsSync(join(target, "Oldest-11111111.js")), false);

  // Byte cap test
  const target2 = temp(t);
  writeFileSync(join(target2, "main-00000000.js"), "1234567890"); // 10 bytes
  const resBytes = mergeAssets(src, target2, { now, maxFiles: 100, maxBytes: 25, timestamps: seedCurrentBuild(target2, now) });
  assert.equal(resBytes.added, 1);
  assert.equal(resBytes.evictedByCap, 2);
  assert.equal(existsSync(join(target2, "Newest-33333333.js")), true);
  assert.equal(existsSync(join(target2, "Middle-22222222.js")), false);
  assert.equal(existsSync(join(target2, "Oldest-11111111.js")), false);
});

test("no overwrite or partial import of conflicting, mutable, oversized or non-browser files", t => {
  const target = temp(t);
  writeFileSync(join(target, "main-12345678.js"), "new");
  for (const unsafe of ["main-12345678.js", "_worker.js", "_redirects", "index.html", "source-12345678.js.map", "bundle.js"]) {
    const old = temp(t);
    writeFileSync(join(old, "a-12345678.js"), "lazy");
    writeFileSync(join(old, unsafe), "old");
    assert.throws(() => mergeAssets(old, target, { now }));
    assert.equal(existsSync(join(target, "a-12345678.js")), false);
    assert.equal(readFileSync(join(target, "main-12345678.js"), "utf8"), "new");
  }

  // Reject single file over limit
  const big = temp(t);
  writeFileSync(join(big, "a-12345678.js"), "1234567890");
  assert.throws(() => mergeAssets(big, target, { now, maxFileBytes: 5 }));
  assert.equal(existsSync(join(target, "a-12345678.js")), false);

  // Reject future timestamp in manifest
  const future = temp(t);
  writeFileSync(join(future, "a-12345678.js"), "lazy");
  writeFileSync(join(future, MANIFEST_FILE), JSON.stringify({
    version: 1,
    files: { "a-12345678.js": now + 10 * HOUR },
  }));
  assert.throws(() => mergeAssets(future, target, { now }));
  assert.equal(existsSync(join(target, "a-12345678.js")), false);
});
