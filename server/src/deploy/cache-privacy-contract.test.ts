import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Step = { uses?: string; with?: Record<string, unknown>; run?: string; if?: string };
type Doc = { jobs?: Record<string, { steps?: Step[] }>; runs?: { steps?: Step[] } };
const root = join(import.meta.dir, "../../..");

function yamlFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory()
    ? yamlFiles(join(dir, e.name)) : /\.ya?ml$/.test(e.name) ? [join(dir, e.name)] : []);
}

const snapshot = "${{ runner.temp }}/probe-public-v2/state.json";
function isSafeCache(file: string, step: Step): boolean {
  const action = (step.uses ?? "").split("@")[0].toLowerCase();
  const config = step.with ?? {};
  if (/^actions\/cache(?:\/|$)/.test(action)) {
    // PD/TiKV 固定版本二进制：key 钉版本，restore 后 sha256sum 校验解压二进制，
    // 缓存仅是传输优化，内容正确性不依赖缓存本身；无 restore-keys 兜底，miss 即回源下载。
    if (file.endsWith("/quality-gate.yml") && action === "actions/cache"
      && config.path === "/tmp/pd-server\n/tmp/tikv-server\n"
      && config.key === "pd-tikv-v8.5.0-linux-amd64-v1"
      && config["restore-keys"] === undefined) return true;
    return file.endsWith("/production-public-surface-probe.yml")
      && ["actions/cache/restore", "actions/cache/save"].includes(action)
      && config.path === snapshot && config.key === "production-external-probe-gates-v2-${{ github.run_id }}-${{ github.run_attempt }}"
      && (action.endsWith("/save")
        ? String(step.if).includes("steps.gate_state.outcome == 'success'") && config["restore-keys"] === undefined
        : String(config["restore-keys"]).trim() === "production-external-probe-gates-v2-");
  }
  if (action === "swatinem/rust-cache") {
    return file.endsWith("/native-client-macos-arm64-preview.yml") && config["cache-targets"] === false
      && config["cache-bin"] === false && config["cache-directories"] === undefined
      && config.workspaces === "native-client" && config.key === "macos-arm64-dependencies-only-v2";
  }
  if (action === "actions/setup-node") return config.cache === undefined && config["package-manager-cache"] === false;
  if (action === "oven-sh/setup-bun") {
    const version = file.endsWith("/quality-gate.yml") ? "1.4.5" : "1.3.11";
    return config["bun-download-url"] === undefined && config["bun-version"] === version;
  }
  if (["actions/setup-python", "actions/setup-java", "msys2/setup-msys2", "opentofu/setup-opentofu"].includes(action)) {
    return config.cache === undefined ? action !== "msys2/setup-msys2" : config.cache === false;
  }
  // 新的缓存 action 或 buildkit 缓存策略须先审计纳入白名单。
  return !action.includes("cache") && !Object.keys(config).some(k => /^(cache|cache-from|cache-to|cache-directories)$/.test(k));
}

describe("公开仓库：fork 可读缓存只保存受限依赖或固定状态标量", () => {
  test("遍历全部 workflow 和仓内 composite steps", () => {
    const files = [...yamlFiles(join(root, ".github/workflows")), ...yamlFiles(join(root, ".github/actions"))];
    expect(files.length).toBeGreaterThan(1);
    for (const file of files) {
      const doc = Bun.YAML.parse(readFileSync(file, "utf8")) as Doc;
      const steps = [...Object.values(doc.jobs ?? {}).flatMap(j => j.steps ?? []), ...(doc.runs?.steps ?? [])];
      for (const step of steps) expect({ file, action: step.uses, permitted: isSafeCache(file, step) }).toMatchObject({ permitted: true });
    }
  });

  test("使用 workflow 的真实暂存脚本：夹带的 trace、认证文件及错误文本均不在可缓存投影中", () => {
    const doc = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/production-public-surface-probe.yml"), "utf8")) as Doc;
    const step = doc.jobs?.probe.steps?.find(s => s.run?.includes("staged.XXXXXX"));
    expect(step?.run).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), "public-cache-fixture-"));
    try {
      mkdirSync(join(dir, ".probe-state"));
      const temp = join(dir, "runner");
      mkdirSync(temp);
      symlinkSync(join(root, "scripts"), join(dir, "scripts"));
      const canary = "synthetic-private-marker";
      const fields = { consecutiveFailures: 21, incidentOpen: true, incidentStartedAt: null };
      writeFileSync(join(dir, ".probe-state", "state.json"), JSON.stringify({
        ...fields, version: 1, diagnostics: canary, contract: { ...fields, lastRunAt: null, rawTrace: canary },
      }));
      for (const sibling of ["auth.trace.zip", "simulated-credentials", "raw-probe-output"])
        writeFileSync(join(dir, ".probe-state", sibling), canary);
      const run = Bun.spawnSync(["bash", "-c", step!.run!], { cwd: dir, env: { ...process.env, RUNNER_TEMP: temp } });
      expect(run.exitCode).toBe(0);
      const publicDir = join(temp, "probe-public-v2");
      expect(readdirSync(publicDir)).toEqual(["state.json"]);
      const projected = readFileSync(join(publicDir, "state.json"), "utf8");
      expect(projected).not.toContain(canary);
      expect(JSON.parse(projected)).toEqual({
        version: 1, consecutiveFailures: 2, incidentOpen: true, incidentStartedAt: null,
        contract: { consecutiveFailures: 2, incidentOpen: true, incidentStartedAt: null, lastRunAt: null },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("目录、通配符、未通过投影及含认证材料的路径一律不允许写缓存", () => {
    const file = "/production-public-surface-probe.yml";
    const good = { path: snapshot, key: "production-external-probe-gates-v2-${{ github.run_id }}-${{ github.run_attempt }}" };
    const step = { uses: "actions/cache/save", if: "steps.gate_state.outcome == 'success'", with: good };
    expect(isSafeCache(file, step)).toBe(true);
    for (const path of [".probe-state", "~/.ssh", "trace.zip", "diagnostics", "${{ runner.temp }}", snapshot+"\nplaywright/**"])
      expect(isSafeCache(file, { ...step, with: { ...good, path } })).toBe(false);
    expect(isSafeCache(file, { ...step, if: "always()" })).toBe(false);
  });
});
