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

// ---- ENOBUFS regression, loud failure, and 72h pruning ----
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GH_MAX_BUFFER, ghRunner, listSuccessfulRuns } from "./retain-pages-assets.mjs";

const script = fileURLToPath(new URL("./retain-pages-assets.mjs", import.meta.url));

function bigRunsPayload(bytes) {
  const runs = [];
  let size = 0;
  for (let i = 0; size < bytes; i++) {
    const r = { ...run, id: 1000 + i, run_attempt: 1, padding: "x".repeat(2000) };
    runs.push(r);
    size += JSON.stringify(r).length;
  }
  return JSON.stringify({ total_count: runs.length, workflow_runs: runs });
}

// Fake `gh` on PATH: serves a large runs listing and optional artifacts per scenario.
function fakeGh(t, { runsJson, artifacts = {}, downloads = {}, failRuns = false }) {
  const bin = temp(t);
  const data = temp(t);
  writeFileSync(join(data, "runs.json"), runsJson);
  writeFileSync(join(data, "artifacts.json"), JSON.stringify(artifacts));
  writeFileSync(join(data, "downloads.json"), JSON.stringify(downloads));
  const impl = `#!/usr/bin/env node
const fs = require("node:fs"); const path = require("node:path");
const data = ${JSON.stringify(data)};
const args = process.argv.slice(2);
if (args[0] === "api" && args[1].includes("/runs?")) {
  if (${failRuns}) { process.stderr.write("HTTP 502\\n"); process.exit(1); }
  const page = Number(new URLSearchParams(args[1].split("?")[1]).get("page") || 1);
  const body = JSON.parse(fs.readFileSync(path.join(data, "runs.json"), "utf8"));
  process.stdout.write(JSON.stringify({ workflow_runs: page === 1 ? body.workflow_runs : [] }));
} else if (args[0] === "api" && args[1].endsWith("/artifacts")) {
  const id = args[1].split("/runs/")[1].split("/")[0];
  const map = JSON.parse(fs.readFileSync(path.join(data, "artifacts.json"), "utf8"));
  process.stdout.write(JSON.stringify({ artifacts: (map[id] || []).map(name => ({ name, expired: false })) }));
} else if (args[0] === "run" && args[1] === "download") {
  const id = args[2]; const dir = args[args.length - 1];
  const map = JSON.parse(fs.readFileSync(path.join(data, "downloads.json"), "utf8"));
  if (!map[id]) { process.stderr.write("no artifact\\n"); process.exit(1); }
  for (const [name, content] of Object.entries(map[id])) fs.writeFileSync(path.join(dir, name), content);
} else { process.stderr.write("unexpected gh " + args.join(" ") + "\\n"); process.exit(2); }
`;
  writeFileSync(join(bin, "gh"), impl);
  chmodSync(join(bin, "gh"), 0o755);
  return bin;
}

function runScript(t, bin, env = {}) {
  const cwd = temp(t);
  mkdirSync(join(cwd, "web/dist/assets"), { recursive: true });
  writeFileSync(join(cwd, "web/dist/assets/main-new11111.js"), "new");
  const runnerTemp = temp(t);
  const res = spawnSync(process.execPath, [script], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PATH: bin + ":" + process.env.PATH, RUNNER_TEMP: runnerTemp, GITHUB_REPOSITORY: repo, SKIP_PREVIOUS_CHUNKS: "", ...env },
  });
  return { ...res, archive: join(runnerTemp, "app-chunks"), assets: join(cwd, "web/dist/assets") };
}

test("gh runner reads a >1.5 MiB stdout response without ENOBUFS", () => {
  const payload = bigRunsPayload(1.6 * 1024 * 1024);
  assert.ok(Buffer.byteLength(payload) > 1.5 * 1024 * 1024);
  assert.ok(GH_MAX_BUFFER >= 32 * 1024 * 1024);
  const payloadFile = join(tmpdir(), `payload-${process.pid}.json`);
  writeFileSync(payloadFile, payload);
  const emit = ["-e", `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(payloadFile)}, "utf8"))`];
  // Default 1 MiB buffer fails, proving the payload size is a real regression case.
  assert.throws(() => ghRunner(emit, { exec: (_cmd, args, opts) => {
    const { maxBuffer: _maxBuffer, ...rest } = opts;
    const r = spawnSync(process.execPath, args, rest);
    if (r.error) throw r.error;
    return r.stdout;
  } }), error => error.code === "ENOBUFS");
  const out = ghRunner(emit, { exec: (_cmd, args, opts) => {
    const r = spawnSync(process.execPath, args, opts);
    if (r.error) throw r.error;
    return r.stdout;
  } });
  assert.equal(JSON.parse(out).workflow_runs.length, JSON.parse(payload).workflow_runs.length);
});

test("CLI carries forward chunks when the runs listing exceeds 1 MiB", t => {
  const realNow = Date.now();
  const prev = { ...run, id: 21, run_attempt: 1, created_at: new Date(realNow - HOUR).toISOString() };
  const big = JSON.parse(bigRunsPayload(1.6 * 1024 * 1024));
  big.workflow_runs.unshift(prev);
  const bin = fakeGh(t, {
    runsJson: JSON.stringify(big),
    artifacts: { 21: ["app-chunks-1"] },
    downloads: { 21: {
      "Old-aaaaaaaa.js": "old",
      [MANIFEST_FILE]: JSON.stringify({ version: 1, files: { "Old-aaaaaaaa.js": realNow - 2 * HOUR } }),
    } },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(big)) > 1024 * 1024);
  const res = runScript(t, bin);
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout + res.stderr, /history unavailable|retention failed/);
  assert.match(res.stdout, /Previous Web run 21 added 1 chunks/);
  assert.equal(existsSync(join(res.assets, "Old-aaaaaaaa.js")), true);
  const manifest = JSON.parse(readFileSync(join(res.archive, MANIFEST_FILE), "utf8"));
  assert.equal(manifest.files["Old-aaaaaaaa.js"], realNow - 2 * HOUR);
});

test("CLI fails the deploy when history cannot be fetched", t => {
  const bin = fakeGh(t, { runsJson: JSON.stringify({ workflow_runs: [] }), failRuns: true });
  const res = runScript(t, bin);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /::error::Web asset retention failed/);
});

test("CLI fails when a previous artifact download fails or its manifest is corrupt", t => {
  const realNow = Date.now();
  const prev = { ...run, id: 31, run_attempt: 1, created_at: new Date(realNow - HOUR).toISOString() };
  const runsJson = JSON.stringify({ workflow_runs: [prev] });
  const missing = runScript(t, fakeGh(t, { runsJson, artifacts: { 31: ["app-chunks-1"] }, downloads: {} }));
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Unable to retain Web chunks from run 31/);

  const corrupt = runScript(t, fakeGh(t, {
    runsJson, artifacts: { 31: ["app-chunks-1"] },
    downloads: { 31: { "Old-aaaaaaaa.js": "old", [MANIFEST_FILE]: "{not json" } },
  }));
  assert.notEqual(corrupt.status, 0);
  assert.match(corrupt.stderr, /Unable to retain Web chunks from run 31/);

  const none = runScript(t, fakeGh(t, { runsJson, artifacts: {}, downloads: {} }));
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /No chunk artifact found/);
});

test("CLI succeeds with no prior successful run in 72h, and when explicitly skipped", t => {
  const bin = fakeGh(t, { runsJson: JSON.stringify({ workflow_runs: [] }) });
  const res = runScript(t, bin);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Archived 1 Web chunks/);
  const skipped = runScript(t, fakeGh(t, { runsJson: "{}", failRuns: true }), { SKIP_PREVIOUS_CHUNKS: "true" });
  assert.equal(skipped.status, 0, skipped.stderr);
});

test("run listing paginates until the 72h window is covered", () => {
  const pages = [];
  const mk = (i, ageH) => ({ ...run, id: i, created_at: new Date(now - ageH * HOUR).toISOString() });
  const all = listSuccessfulRuns(repo, (...args) => {
    const page = Number(new URLSearchParams(args[1].split("?")[1]).get("page"));
    pages.push(page);
    if (page === 1) return JSON.stringify({ workflow_runs: Array.from({ length: 100 }, (_, i) => mk(i + 1, 1)) });
    if (page === 2) return JSON.stringify({ workflow_runs: [...Array.from({ length: 10 }, (_, i) => mk(200 + i, 70)), mk(300, 80)] });
    throw new Error("unexpected page");
  }, now);
  assert.deepEqual(pages, [1, 2]);
  assert.equal(all.length, 111);
});

test(">72h chunks are pruned from the published directory and from the next manifest", t => {
  const target = temp(t);
  writeFileSync(join(target, "main-new11111.js"), "new");
  const src = temp(t);
  writeFileSync(join(src, "Keep-aaaaaaaa.js"), "keep");
  writeFileSync(join(src, "Edge-bbbbbbbb.js"), "edge");
  writeFileSync(join(src, "Gone-cccccccc.js"), "gone");
  writeFileSync(join(src, MANIFEST_FILE), JSON.stringify({ version: 1, files: {
    "Keep-aaaaaaaa.js": now - 71 * HOUR,
    "Edge-bbbbbbbb.js": now - RETENTION_MS,
    "Gone-cccccccc.js": now - RETENTION_MS - 1,
  } }));
  const timestamps = seedCurrentBuild(target, now);
  const res = mergeAssets(src, target, { now, timestamps });
  assert.equal(res.expired, 1);
  assert.deepEqual(readdirSync(target).sort(), ["Edge-bbbbbbbb.js", "Keep-aaaaaaaa.js", "main-new11111.js"]);
  const archiveDir = temp(t);
  writeArchive(target, archiveDir, timestamps, now);
  assert.deepEqual(readdirSync(archiveDir).sort(), ["Edge-bbbbbbbb.js", "Keep-aaaaaaaa.js", "main-new11111.js", MANIFEST_FILE]);
  const manifest = JSON.parse(readFileSync(join(archiveDir, MANIFEST_FILE), "utf8"));
  assert.equal("Gone-cccccccc.js" in manifest.files, false);
});

test("download retries only transient failures and never merges a partial attempt", t => {
  for (const scenario of ["recover", "timeout", "forbidden"]) {
    const target = temp(t);
    const dirs = [];
    const delays = [];
    const restore = () => retain(target, repo, (...args) => {
      if (args[0] === "api") return JSON.stringify(args[1].endsWith("/artifacts")
        ? { artifacts: [{ name: "app-chunks-2" }] } : { workflow_runs: [run] });
      const dir = args.at(-1);
      dirs.push(dir);
      if (scenario === "forbidden") throw new Error("HTTP 403");
      if (scenario === "recover" && dirs.length === 3) {
        writeFileSync(join(dir, "Final-abcdefgh.js"), "ok");
        return;
      }
      writeFileSync(join(dir, "Partial-abcdefgh.js"), "broken");
      throw Object.assign(new Error("download failed"), dirs.length === 1
        ? { code: "ETIMEDOUT" } : { stderr: "TLS handshake timeout" });
    }, { now, pause: ms => delays.push(ms) });
    if (scenario === "recover") assert.equal(restore().added, 1);
    else assert.throws(restore, /Unable to retain/);
    assert.equal(existsSync(join(target, "Partial-abcdefgh.js")), false);
    assert.equal(dirs.length, scenario === "forbidden" ? 1 : 3);
    assert.deepEqual(delays, scenario === "forbidden" ? [] : [1000, 2000]);
    assert.ok(dirs.every(dir => !existsSync(dir)));
  }
});
