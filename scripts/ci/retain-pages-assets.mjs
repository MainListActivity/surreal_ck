// Only copy immutable browser chunks from prior successful production runs.
// Never merge an old entry document, Pages routing rule, source map or worker.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const chunk = /^[\w.-]+-[\w-]{8}\.(?:js|css)$/;
export function mergeAssets(directory, target) {
  const files = readdirSync(directory, { withFileTypes: true });
  const missing = [];
  for (const file of files) {
    if (!file.isFile() || !chunk.test(file.name)) throw new Error("unexpected asset");
    const dest = join(target, file.name);
    if (!existsSync(dest)) missing.push(file.name);
    else if (!readFileSync(dest).equals(readFileSync(join(directory, file.name)))) throw new Error("asset collision");
  }
  for (const file of missing) copyFileSync(join(directory, file), join(target, file));
  return missing.length;
}

export function trustedRuns(runs, repo, now = Date.now()) {
  return runs.filter(r => r.path === ".github/workflows/deploy-production.yml"
    && r.repository?.full_name === repo && r.head_repository?.full_name === repo && r.head_branch === "main"
    && ["workflow_run", "workflow_dispatch"].includes(r.event) && r.conclusion === "success"
    && Number.isSafeInteger(r.id) && Number.isSafeInteger(r.run_attempt)
    && Date.parse(r.created_at) >= now - 86400000).slice(0, 8);
}

export function retain(target, repo, gh) {
  const runs = gh("api", "repos/" + repo + "/actions/workflows/deploy-production.yml/runs?branch=main&status=success&per_page=10");
  for (const run of trustedRuns(JSON.parse(runs).workflow_runs, repo)) {
    const prefix = "repos/" + repo + "/actions/runs/" + run.id;
    const name = "app-chunks-" + run.run_attempt;
    const dir = mkdtempSync(join(tmpdir(), "app-chunks-"));
    try {
      const { artifacts } = JSON.parse(gh("api", prefix + "/artifacts"));
      if (!artifacts.some(a => !a.expired && a.name === name)) continue;
      gh("run", "download", String(run.id), "--repo", repo, "--name", name, "--dir", dir);
      console.log("Previous Web run %d added %d chunks", run.id, mergeAssets(dir, target));
    } catch {
      console.warn("::warning::Unable to retain Web chunks from run " + run.id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const assets = "web/dist/assets";
  // Snapshot this build only. Re-archiving inherited files would make retention unbounded.
  const archive = join(process.env.RUNNER_TEMP, "app-chunks");
  mkdirSync(archive);
  for (const file of readdirSync(assets, { withFileTypes: true })) {
    if (file.isFile() && chunk.test(file.name)) copyFileSync(join(assets, file.name), join(archive, file.name));
  }
  if (process.env.SKIP_PREVIOUS_CHUNKS !== "true") {
    try {
      const deadline = Date.now() + 90000;
      retain(assets, process.env.GITHUB_REPOSITORY, (...args) => {
        if (Date.now() >= deadline) throw new Error("history deadline");
        return execFileSync("gh", args, { timeout: 15000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      });
    } catch {
      // History service failure must not strand an already activated origin.
      console.warn("::warning::Web asset history unavailable");
    }
  }
}
