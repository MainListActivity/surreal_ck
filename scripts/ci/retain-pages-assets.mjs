// Retain immutable browser chunks from prior successful production runs for 72h.
// Never merge an old entry document, Pages routing rule, source map, manifest or worker.
import { execFileSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const RETENTION_MS = 72 * 60 * 60 * 1000;
export const MAX_RETAINED_FILES = 4000;
export const MAX_RETAINED_BYTES = 100 * 1024 * 1024;
export const MAX_SINGLE_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_LEGACY_RUNS = 30;
export const MANIFEST_FILE = "manifest.json";
// Node's execFileSync defaults to a 1 MiB stdout buffer; 100 workflow runs already exceed it (ENOBUFS).
export const GH_MAX_BUFFER = 32 * 1024 * 1024;
export const RUNS_PER_PAGE = 100;
export const MAX_RUN_PAGES = 10;
export const CHUNK_PATTERN = /^[\w.-]+-[\w-]{8}\.(?:js|css)$/;

function readManifest(directory, now) {
  const path = join(directory, MANIFEST_FILE);
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (!parsed || typeof parsed !== "object" || parsed.version !== 1
    || !parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) {
    throw new Error("invalid asset manifest");
  }
  const map = new Map();
  for (const [name, ts] of Object.entries(parsed.files)) {
    if (!CHUNK_PATTERN.test(name)) throw new Error("unexpected asset");
    if (!Number.isSafeInteger(ts) || ts <= 0 || ts > now + 60_000) throw new Error("invalid asset timestamp");
    map.set(name, ts);
  }
  return map;
}

export function seedCurrentBuild(target, now = Date.now()) {
  const timestamps = new Map();
  for (const file of readdirSync(target, { withFileTypes: true })) {
    if (file.isFile() && CHUNK_PATTERN.test(file.name)) timestamps.set(file.name, now);
  }
  return timestamps;
}

export function mergeAssets(directory, target, options = {}) {
  const {
    now = Date.now(),
    fallbackTimestamp = now,
    retentionMs = RETENTION_MS,
    maxFiles = MAX_RETAINED_FILES,
    maxBytes = MAX_RETAINED_BYTES,
    maxFileBytes = MAX_SINGLE_FILE_BYTES,
    timestamps = new Map(),
  } = options;

  const manifest = readManifest(directory, now);
  const entries = readdirSync(directory, { withFileTypes: true });
  const candidates = [];
  let expired = 0;

  for (const entry of entries) {
    if (entry.name === MANIFEST_FILE) {
      if (!entry.isFile()) throw new Error("unexpected asset");
      continue;
    }
    if (!entry.isFile() || !CHUNK_PATTERN.test(entry.name)) throw new Error("unexpected asset");
    const ts = manifest ? manifest.get(entry.name) : fallbackTimestamp;
    if (!Number.isSafeInteger(ts) || ts <= 0 || ts > now + 60_000) throw new Error("unexpected asset");

    const src = join(directory, entry.name);
    const size = statSync(src).size;
    if (size > maxFileBytes) throw new Error("asset exceeds single-file limit");

    const dest = join(target, entry.name);
    if (existsSync(dest)) {
      if (!readFileSync(dest).equals(readFileSync(src))) throw new Error("asset collision");
      const prev = timestamps.get(entry.name);
      if (prev === undefined || ts > prev) timestamps.set(entry.name, ts);
      continue;
    }
    if (ts < now - retentionMs) {
      expired++;
      continue;
    }
    candidates.push({ name: entry.name, src, dest, size, ts });
  }

  // Retain newest chunks first so file-count or byte caps evict the oldest chunks first.
  candidates.sort((a, b) => (b.ts - a.ts) || a.name.localeCompare(b.name));

  let currentFiles = 0;
  let currentBytes = 0;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (!entry.isFile() || !CHUNK_PATTERN.test(entry.name)) continue;
    currentFiles++;
    currentBytes += statSync(join(target, entry.name)).size;
  }

  let added = 0;
  let evictedByCap = 0;
  for (const item of candidates) {
    if (currentFiles + 1 > maxFiles || currentBytes + item.size > maxBytes) {
      evictedByCap++;
      continue;
    }
    copyFileSync(item.src, item.dest);
    timestamps.set(item.name, item.ts);
    currentFiles++;
    currentBytes += item.size;
    added++;
  }

  return { added, expired, evictedByCap, hasManifest: manifest !== null };
}

export function writeArchive(target, archiveDir, timestamps, now = Date.now()) {
  mkdirSync(archiveDir, { recursive: true });
  const files = {};
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (!entry.isFile() || !CHUNK_PATTERN.test(entry.name)) continue;
    copyFileSync(join(target, entry.name), join(archiveDir, entry.name));
    files[entry.name] = timestamps.get(entry.name) ?? now;
  }
  writeFileSync(join(archiveDir, MANIFEST_FILE), JSON.stringify({ version: 1, files }) + "\n");
  return Object.keys(files).length;
}

export function trustedRuns(runs, repo, now = Date.now(), retentionMs = RETENTION_MS) {
  return runs
    .filter(r => r.path === ".github/workflows/deploy-production.yml"
      && r.repository?.full_name === repo && r.head_repository?.full_name === repo && r.head_branch === "main"
      && ["workflow_run", "workflow_dispatch"].includes(r.event) && r.conclusion === "success"
      && Number.isSafeInteger(r.id) && Number.isSafeInteger(r.run_attempt)
      && Date.parse(r.created_at) >= now - retentionMs)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .slice(0, MAX_LEGACY_RUNS);
}

export function ghRunner(args, options = {}) {
  const { deadline = Infinity, exec = execFileSync } = options;
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("history deadline");
  return exec("gh", args, {
    timeout: Math.min(15_000, remaining),
    encoding: "utf8",
    maxBuffer: GH_MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// Only the fields trustedRuns() inspects, so each page stays far below any buffer limit.
const RUN_FIELDS = "{workflow_runs: [.workflow_runs[] | {id, run_attempt, path, event, conclusion, "
  + "head_branch, created_at, repository: {full_name: .repository.full_name}, "
  + "head_repository: {full_name: .head_repository.full_name}}]}";

export function listSuccessfulRuns(repo, gh, now = Date.now(), retentionMs = RETENTION_MS) {
  const all = [];
  for (let page = 1; page <= MAX_RUN_PAGES; page++) {
    const body = gh("api", "repos/" + repo + "/actions/workflows/deploy-production.yml/runs?branch=main&status=success"
      + "&per_page=" + RUNS_PER_PAGE + "&page=" + page, "--jq", RUN_FIELDS);
    const runs = JSON.parse(body).workflow_runs;
    if (!Array.isArray(runs)) throw new Error("unexpected workflow runs response");
    all.push(...runs);
    // Runs are newest first: stop once this page reaches past the 72h window or is the last page.
    const oldest = runs.length ? Date.parse(runs.at(-1).created_at) : NaN;
    if (runs.length < RUNS_PER_PAGE || !(oldest >= now - retentionMs)) return all;
  }
  throw new Error("workflow run history exceeds " + MAX_RUN_PAGES + " pages within the retention window");
}

function downloadChunks(gh, repo, id, name, dir, pause) {
  for (let attempt = 1; ; attempt++) {
    const destination = join(dir, String(attempt));
    mkdirSync(destination);
    try {
      gh("run", "download", String(id), "--repo", repo, "--name", name, "--dir", destination);
      return destination;
    } catch (error) {
      const transient = /ETIMEDOUT|ECONNRESET|EAI_AGAIN|timed? out|timeout|unexpected EOF|connection reset|HTTP (429|5\d\d)\b/i;
      if (attempt >= 3 || !transient.test([error?.code, error?.message, error?.stderr].join(" "))) throw error;
      console.warn("Web chunk download interrupted, retry %d/2", attempt);
      pause(attempt * 1000);
    }
  }
}

export function retain(target, repo, gh, options = {}) {
  const {
    now = Date.now(),
    retentionMs = RETENTION_MS,
    maxFiles = MAX_RETAINED_FILES,
    maxBytes = MAX_RETAINED_BYTES,
    maxFileBytes = MAX_SINGLE_FILE_BYTES,
    timestamps = seedCurrentBuild(target, now),
    pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  } = options;
  const runs = listSuccessfulRuns(repo, gh, now, retentionMs);
  let totalAdded = 0;
  let totalExpired = 0;
  let totalEvicted = 0;
  const candidates = trustedRuns(runs, repo, now, retentionMs);
  let restored = false;
  for (const run of candidates) {
    const prefix = "repos/" + repo + "/actions/runs/" + run.id;
    const name = "app-chunks-" + run.run_attempt;
    const dir = mkdtempSync(join(tmpdir(), "app-chunks-"));
    try {
      const { artifacts } = JSON.parse(gh("api", prefix + "/artifacts"));
      if (!artifacts.some(a => !a.expired && a.name === name)) continue;
      const download = downloadChunks(gh, repo, run.id, name, dir, pause);
      const fallbackTimestamp = Date.parse(run.created_at);
      const result = mergeAssets(download, target, {
        now, fallbackTimestamp, retentionMs, maxFiles, maxBytes, maxFileBytes, timestamps,
      });
      totalAdded += result.added;
      totalExpired += result.expired;
      totalEvicted += result.evictedByCap;
      console.log(
        "Previous Web run %d added %d chunks (expired=%d, evicted=%d, manifest=%s)",
        run.id, result.added, result.expired, result.evictedByCap, result.hasManifest,
      );
      restored = true;
      // A manifest-bearing artifact already carries the rolling 72h window up to that run.
      if (result.hasManifest) break;
    } catch (error) {
      // Fail the deploy: continuing would publish without the previous chunks.
      throw new Error("Unable to retain Web chunks from run " + run.id + ": " + (error?.message ?? error), { cause: error });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (candidates.length > 0 && !restored) {
    throw new Error("No chunk artifact found in " + candidates.length + " successful production run(s) within 72h");
  }
  return { added: totalAdded, expired: totalExpired, evictedByCap: totalEvicted, timestamps, candidates: candidates.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const now = Date.now();
  const assets = "web/dist/assets";
  const archive = join(process.env.RUNNER_TEMP, "app-chunks");
  const timestamps = seedCurrentBuild(assets, now);
  if (process.env.SKIP_PREVIOUS_CHUNKS !== "true") {
    const deadline = Date.now() + 90_000;
    try {
      const result = retain(assets, process.env.GITHUB_REPOSITORY,
        (...args) => ghRunner(args, { deadline }), { now, timestamps });
      console.log("Retained %d previous Web chunks from %d candidate run(s) (expired=%d, evicted=%d)",
        result.added, result.candidates, result.expired, result.evictedByCap);
    } catch (error) {
      // Retention failure must fail the deploy instead of silently publishing without old chunks.
      console.error("::error::Web asset retention failed: " + (error?.message ?? error));
      if (error?.stderr) console.error(String(error.stderr).trim());
      process.exitCode = 1;
    }
  }
  const archived = writeArchive(assets, archive, timestamps, now);
  console.log("Archived %d Web chunks with 72h retention manifest", archived);
}
