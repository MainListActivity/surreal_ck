import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requiredReleaseEnvKeys } from "../config/feature-config";

/**
 * 发布工作流契约测试：解析 .github/workflows 下的 YAML，断言 origin 发布、
 * 手动入口、Production 编排与前端定向恢复的结构性约束。
 */

type Doc = Record<string, any>;
type Step = Record<string, any>;

const WORKFLOWS = join(import.meta.dir, "../../../.github/workflows");

function load(file: string): Doc {
  return Bun.YAML.parse(readFileSync(join(WORKFLOWS, file), "utf8")) as Doc;
}

function onKeys(doc: Doc): string[] {
  return Object.keys(doc.on ?? {});
}

function jobsOf(doc: Doc): Array<[string, Doc]> {
  return Object.entries(doc.jobs ?? {}) as Array<[string, Doc]>;
}

function stepsOf(doc: Doc): Array<[string, Doc, Step]> {
  const out: Array<[string, Doc, Step]> = [];
  for (const [jobName, job] of jobsOf(doc)) {
    for (const step of job.steps ?? []) out.push([jobName, job, step]);
  }
  return out;
}

function runsOf(doc: Doc): string[] {
  return stepsOf(doc)
    .map(([, , step]) => step.run)
    .filter((run): run is string => typeof run === "string");
}

function usesOf(doc: Doc): string[] {
  const uses: string[] = [];
  for (const [, job] of jobsOf(doc)) {
    if (typeof job.uses === "string") uses.push(job.uses);
  }
  for (const [, , step] of stepsOf(doc)) {
    if (typeof step.uses === "string") uses.push(step.uses);
  }
  return uses;
}

function needsOf(job: Doc): string[] {
  return [job.needs ?? []].flat().filter((n): n is string => typeof n === "string");
}

/** 以 workflow 中 probe 作业的 run 原文执行 hold_seconds 校验；返回退出码。 */
function runHoldCheck(run: string, holdSeconds: string): number | null {
  const proc = Bun.spawnSync(["bash", "-c", run], {
    env: { ...process.env, PROBE_SHA: "a".repeat(40), HOLD_SECONDS: holdSeconds },
  });
  return proc.exitCode;
}

/** 在指定目录以 set -euo pipefail 执行一段 run 原文；返回退出码。 */
function runIn(cwd: string, script: string): number | null {
  const proc = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${script}`], { cwd });
  return proc.exitCode;
}

/** 在指定目录以 set -euo pipefail 执行一段 run 原文，注入环境变量；返回退出码与标准输出。 */
function runCapture(cwd: string, script: string, env: Record<string, string>): { code: number | null; stdout: string } {
  const proc = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${script}`], { cwd, env: { ...process.env, ...env } });
  return { code: proc.exitCode, stdout: proc.stdout.toString() };
}

describe("发布健康门禁（真实脚本，curl 隔离）", () => {
  for (const file of ["deploy-production.yml", "release-frontend-recovery.yml"]) {
    test(file + " 重试启动抖动，最终通过须 HTTP 成功且库 ready", () => {
      const verify = runsOf(load(file)).find(run => run.includes("--retry-delay 5 https://l.maplayer.top/health"));
      const command = verify?.replace(/\\\n\s*/g, " ").split("\n").find(line => line.includes("https://l.maplayer.top/health"));
      expect(command).toContain("--retry-all-errors");
      expect(command).toContain("--fail");
      expect(command).toContain("| jq");
      for (const [code, database, expected] of [[0, "up", true], [22, "up", false], [0, "down", false], [0, "up", true]] as const) {
        const stub = "curl() { echo '{\"status\":\"ok\",\"surrealdb\":\"" + database + "\"}'; return " + code + "; }\n";
        expect(runIn(WORKFLOWS, stub + command) === 0).toBe(expected);
      }
    });
  }

  test("独立部署 Caddy 两路径转发，安装与升级不因一次 503 中止", () => {
    const root = join(WORKFLOWS, "../..");
    const rendered = readFileSync(join(root, "deployer/src/render.ts"), "utf8");
    for (const path of ["/health", "/api/*"]) {
      expect(rendered).toContain("handle " + path + " {\n    reverse_proxy server:8080");
    }
    const dir = mkdtempSync(join(tmpdir(), "stack-readiness-"));
    try {
      mkdirSync(join(dir, "web"));
      writeFileSync(join(dir, "web/index.html"), "fixture");
      const script = `
tls_mode=public
app_domain=fixture.invalid
source deployer/scripts/stack-common.sh
compose_images_match() { return 0; }
sleep() { :; }
curl() {
  if [[ "$*" == */health ]]; then
    if [ ! -f "$state/first" ]; then touch "$state/first"; return 22; fi
    if [ ! -f "$state/second" ]; then touch "$state/second"; echo '{"status":"degraded","surrealdb":"down"}'; return 0; fi
    echo '{"status":"ok","surrealdb":"up"}'
  else
    printf fixture
  fi
}
wait_healthy 5
test -f "$state/second"
`;
      expect(runCapture(root, script, { state: dir }).code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Compose 冒烟与 LiveKit 压测如实识别状态变化，不启动容器或发流", () => {
    const step = runsOf(load("compose-smoke.yml")).find(run => run.includes("127.0.0.1:8080/health"));
    expect(step).toContain('"surrealdb":"up"');
    const loadScript = readFileSync(join(WORKFLOWS, "../../scripts/deploy/livekit/load.sh"), "utf8");
    const probe = loadScript.replace(/\\\n\s*/g, " ").split("\n").find(line => line.includes('"$HEALTH_URL"'));
    expect(probe).toContain("--fail");
    for (const up of [true, false, true]) {
      const payload = JSON.stringify(up ? { status: "ok", surrealdb: "up" } : { status: "degraded", surrealdb: "down" });
      const stub = "HEALTH_URL=fixture; docker() { :; }; sleep() { :; }; curl() { echo '" + payload + "'; return " + (up ? 0 : 22) + "; }\n";
      expect(runIn(WORKFLOWS, stub + step) === 0).toBe(up);
      expect(runIn(WORKFLOWS, stub + probe) === 0).toBe(up);
    }
  });
});

describe("GitHub Actions 供应链固定", () => {
  test("所有 workflow 的第三方 uses 均固定到 40 位 commit SHA", () => {
    const files = readdirSync(WORKFLOWS).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      for (const use of usesOf(load(file))) {
        if (use.startsWith("./") || use.startsWith("docker://")) continue;
        expect({ file, use }).toMatchObject({ use: expect.stringMatching(/^[^/\s]+\/[^@\s]+@[0-9a-f]{40}$/) });
      }
    }
  });
});

const FILES = [
  "deploy-origin.yml",
  "deploy-origin-manual.yml",
  "deploy-production.yml",
  "release-frontend-recovery.yml",
] as const;

describe("deploy-origin.yml（workflow_call 发布核心）", () => {
  const doc = load("deploy-origin.yml");

  test("只能被调用：on 仅包含 workflow_call，不含 workflow_dispatch", () => {
    expect(onKeys(doc)).toEqual(["workflow_call"]);
  });

  test("workflow_call 的 sha 与 approval_ref 均为必填", () => {
    const inputs = doc.on.workflow_call.inputs;
    expect(inputs.sha?.required).toBe(true);
    expect(inputs.approval_ref?.required).toBe(true);
  });

  test("顶层 permissions 为空对象", () => {
    expect(doc.permissions).toEqual({});
  });

  test("job origin 的 environment.name 为 production", () => {
    const origin = doc.jobs.origin;
    expect(origin.environment?.name).toBe("production");
  });

  test("job origin 的 concurrency：group 为 production-origin 且 cancel-in-progress 为 false", () => {
    const concurrency = doc.jobs.origin.concurrency;
    expect(concurrency?.group).toBe("production-origin");
    expect(concurrency?.["cancel-in-progress"]).toBe(false);
  });

  test("任何 run 脚本都不得以 ssh origin 单会话激活", () => {
    for (const run of runsOf(doc)) {
      expect(run).not.toMatch(/\bssh\s+origin\b/);
    }
  });

  test("存在调用 origin-release-ci.sh 的步骤", () => {
    const calls = runsOf(doc).filter((run) => run.includes("origin-release-ci.sh"));
    expect(calls.length).toBeGreaterThan(0);
  });

  test("交付服务更新仅在 origin 验证成功后尝试，且更新结果不改变 origin 发布结果", () => {
    const steps = doc.jobs.origin.steps as Step[];
    const activate = steps.findIndex(step => String(step.run).includes("bash scripts/deploy/origin-release-ci.sh"));
    const update = steps[activate + 1];
    expect(activate).toBeGreaterThanOrEqual(0);
    expect(update?.name).toBe("Update delivery service after origin verification");
    expect(update?.if).toBeUndefined();
    expect(update?.["continue-on-error"]).toBe(true);
    expect(update?.env).toEqual({
      ORIGIN_STATE: "${{ steps.origin_activate.outputs.origin_state }}",
    });
    expect(steps[activate + 3]?.name).toBe("Remove SSH key");
    const root = mkdtempSync(join(tmpdir(), "delivery-update-workflow-"));
    try {
      writeFileSync(join(root, "ssh"), [
        "#!/usr/bin/env bash",
        '[[ "$*" == *"sudo -n -- /usr/local/sbin/sck-delivery-update \'abc1234-ci42\'"* ]] || exit 126',
        'printf "%s\\n" "$FIXTURE_RESULT"',
        'printf "%s\\n" fixture-stderr >&2',
        'exit "$FIXTURE_EXIT"',
      ].join("\n"), { mode: 0o755 });
      for (const [result, code, message] of [
        ["updated", "0", "delivery update abc1234-ci42 updated"],
        ["deferred", "0", "::warning::delivery update abc1234-ci42 deferred"],
        ["rolled-back", "1", "::warning::delivery update abc1234-ci42 rolled-back"],
        ["helper-not-installed", "0", "delivery update abc1234-ci42 helper-not-installed"],
        ["fixture-untrusted-stdout", "255", "::warning::delivery update abc1234-ci42 unavailable"],
      ] as const) {
        const run = Bun.spawnSync(["bash", "-c", String(update?.run)], {
          env: {
            PATH: `${root}:${process.env.PATH}`,
            RELEASE_ID: "abc1234-ci42",
            FIXTURE_RESULT: result.startsWith("fixture-") ? result : `abc1234-ci42 ${result}`,
            FIXTURE_EXIT: code,
          },
        });
        expect(run.exitCode).toBe(0);
        expect(run.stdout.toString().trim()).toBe(message);
        expect(run.stderr.toString()).toBe("");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("生产 origin 作业失败时在清理 SSH 前补发公司告警", () => {
    const steps = doc.jobs.origin.steps as Step[];
    const index = steps.findIndex(step => String(step.run).includes("sck-ops-alert --company-only"));
    const alert = steps[index];
    expect(index).toBeGreaterThan(steps.findIndex(step => step.name === "Configure SSH"));
    expect(alert?.if).toBe("${{ failure() && inputs.alert_on_failure && steps.origin_ssh.outcome == 'success' }}");
    expect(steps[index + 1]?.name).toBe("Remove SSH key");
    expect(doc.on.workflow_call.inputs.alert_on_failure.default).toBe(false);
    expect(load("deploy-production.yml").jobs.origin.with.alert_on_failure).toBe(true);
  });

  test("ALL_SECRETS（toJSON(secrets)）只出现在 Build release bundle and env additions 步骤中", () => {
    const withSecrets = stepsOf(doc).filter(([, , step]) => JSON.stringify(step).includes("toJSON(secrets)"));
    expect(withSecrets.length).toBe(1);
    expect(withSecrets[0]?.[2].name).toBe("Build release bundle and env additions");
  });

  test("env additions 显式配置生产访客与名册会议同源入口", () => {
    const build = (doc.jobs.origin.steps as Step[]).find((step) => step.name === "Build release bundle and env additions");
    expect(String(build?.run ?? "")).toContain('printf \'MEETING_GUEST_ORIGIN=%s\\n\' "https://l.maplayer.top" >> env.additions');
    expect(String(build?.run ?? "")).toContain('printf \'MEETING_ROSTER_ORIGIN=%s\\n\' "https://l.maplayer.top" >> env.additions');
  });

  test("上传步骤与激活步骤存在，且其 run 不含 systemctl、--launch 或 --recover", () => {
    const upload = stepsOf(doc).find(([, , step]) => String(step.name).startsWith("Upload release bundle"));
    const activate = stepsOf(doc).find(([, , step]) => String(step.name).startsWith("Activate release on origin"));
    expect(upload).toBeDefined();
    expect(activate).toBeDefined();
    for (const step of [upload![2], activate![2]]) {
      const run = String(step.run ?? "");
      expect(run).not.toContain("systemctl");
      expect(run).not.toContain("--launch");
      expect(run).not.toContain("--recover");
    }
  });

  test("上传步骤注册失败清理（trap 先于第一次 scp），且清理的是暂存件路径", () => {
    const upload = stepsOf(doc).find(([, , step]) => String(step.name).startsWith("Upload release bundle"));
    const run = String(upload![2].run ?? "");
    expect(run).toContain("trap cleanup_staged EXIT");
    expect(run.indexOf("trap cleanup_staged EXIT")).toBeLessThan(run.indexOf("stage_upload env.additions"));
    expect(run).toContain("rm -f /tmp/surreal_ck-env-");
  });

  test("所有非本地 uses 均为 owner/repo@<40 位小写 hex>", () => {
    for (const use of usesOf(doc)) {
      if (use.startsWith("./")) continue;
      expect(use).toMatch(/^[^/\s]+\/[^@\s]+@[0-9a-f]{40}$/);
    }
  });

  test("顶层不设 concurrency：被 Deploy production 与手动入口调用时，不得在被调用工作流上叠加顶层发布锁（嵌套死锁）", () => {
    expect(doc.concurrency).toBeUndefined();
  });
});

describe("deploy-origin-manual.yml（手动入口）", () => {
  const doc = load("deploy-origin-manual.yml");

  test("on 仅包含 workflow_dispatch", () => {
    expect(onKeys(doc)).toEqual(["workflow_dispatch"]);
  });

  test("inputs 含 sha 与 approval_ref", () => {
    const inputs = doc.on.workflow_dispatch.inputs ?? {};
    expect(inputs).toHaveProperty("sha");
    expect(inputs).toHaveProperty("approval_ref");
  });

  test("顶层 concurrency 为 production-release 且 cancel-in-progress 为 false", () => {
    expect(doc.concurrency?.group).toBe("production-release");
    expect(doc.concurrency?.["cancel-in-progress"]).toBe(false);
  });

  test("inputs 含 dry_run（boolean，默认 false）与 hold_seconds（string，默认 \"0\"）", () => {
    const inputs = doc.on.workflow_dispatch.inputs ?? {};
    expect(inputs.dry_run?.type).toBe("boolean");
    expect(inputs.dry_run?.default).toBe(false);
    expect(inputs.hold_seconds?.type).toBe("string");
    expect(inputs.hold_seconds?.default).toBe("0");
  });

  test("probe 只在 dry_run 时运行，不使用 environment 也不引用 secrets；origin 排除 dry_run", () => {
    const probe = doc.jobs.probe;
    expect(String(probe.if ?? "")).toContain("inputs.dry_run");
    expect(probe.environment).toBeUndefined();
    expect(JSON.stringify(probe)).not.toContain("secrets.");
    expect(String(doc.jobs.origin.if)).toContain("!inputs.dry_run");
  });

  test("hold_seconds 在 sleep 之前校验：0 放行，负数、非整数与超过 900 均拒绝", () => {
    const run = String(doc.jobs.probe.steps[0].run ?? "");
    expect(run.indexOf("-le 900")).toBeGreaterThan(-1);
    expect(run.indexOf("-le 900")).toBeLessThan(run.indexOf("sleep "));
    expect(runHoldCheck(run, "0")).toBe(0);
    expect(runHoldCheck(run, "901")).not.toBe(0);
    expect(runHoldCheck(run, "-1")).not.toBe(0);
    expect(runHoldCheck(run, "abc")).not.toBe(0);
  });

  test("job origin 的 if 限定 refs/heads/main", () => {
    expect(String(doc.jobs.origin.if)).toContain("refs/heads/main");
  });

  test("job origin 复用 ./.github/workflows/deploy-origin.yml", () => {
    expect(doc.jobs.origin.uses).toBe("./.github/workflows/deploy-origin.yml");
  });

  test("job origin 的 with 含 sha 与 approval_ref", () => {
    const withBlock = doc.jobs.origin.with ?? {};
    expect(withBlock).toHaveProperty("sha");
    expect(withBlock).toHaveProperty("approval_ref");
  });

  test("所有非本地 uses 均为 owner/repo@<40 位小写 hex>", () => {
    for (const use of usesOf(doc)) {
      if (use.startsWith("./")) continue;
      expect(use).toMatch(/^[^/\s]+\/[^@\s]+@[0-9a-f]{40}$/);
    }
  });
});

describe("deploy-production.yml（自动发布编排）", () => {
  const doc = load("deploy-production.yml");

  test("job origin 调用 ./.github/workflows/deploy-origin.yml 且 with 含 approval_ref", () => {
    expect(doc.jobs.origin.uses).toBe("./.github/workflows/deploy-origin.yml");
    expect(doc.jobs.origin.with).toHaveProperty("approval_ref");
  });

  test("job deploy 的 needs 包含 origin（保持原有行为）", () => {
    expect(needsOf(doc.jobs.deploy)).toContain("origin");
  });

  test("job precheck 仍然存在", () => {
    expect(doc.jobs.precheck).toBeDefined();
  });

  test("server release env 契约在静态配置校验前执行，secret 只注入校验步骤", () => {
    const contractJob = doc.jobs["server-config-contract"];
    expect(contractJob).toBeDefined();
    expect(needsOf(doc.jobs.precheck)).toContain("server-config-contract");
    expect(contractJob.environment?.name).toBe("production");
    expect(contractJob.env?.ALL_SECRETS).toBeUndefined();
    const steps = contractJob.steps as Step[];
    const validate = steps.find((step) => step.name === "Validate server release env contract");
    expect(String(validate?.run ?? "")).toContain("bun server/src/config/check-release-env.ts");
    const contractCheckout = steps.find((step) => step.name === "Checkout the CI-approved commit for config contract");
    // check-release-env.ts 引用 @surreal-ck/shared/public-entry，稀疏检出缺 shared 会让发布中止。
    expect(String(contractCheckout?.with?.["sparse-checkout"] ?? "").split(/\s+/u)).toEqual(expect.arrayContaining(["server/src/config", "shared"]));
    expect(validate?.env?.ALL_SECRETS).toBeUndefined();
    expect(validate?.env?.ALL_VARS).toBeUndefined();
    expect(readFileSync(join(WORKFLOWS, "deploy-production.yml"), "utf8")).not.toContain("toJSON(secrets)");
    expect(validate?.env?.PADDLE_ENVIRONMENT).toBe("${{ vars.PADDLE_ENVIRONMENT }}");
    const deterministicOrVariable = new Set(["MEETING_GUEST_ORIGIN", "MEETING_ROSTER_ORIGIN", "PADDLE_ENVIRONMENT"]);
    for (const key of requiredReleaseEnvKeys().filter((item) => !deterministicOrVariable.has(item))) {
      expect(validate?.env?.[`ORIGIN_ENV_${key}`]).toBe('${{ secrets.ORIGIN_ENV_' + key + ' }}');
    }
    for (const step of steps.filter((item) => item !== validate)) {
      expect(JSON.stringify(step)).not.toContain("secrets.ORIGIN_ENV_");
    }
  });

  describe("Paddle 结账发布配置", () => {
    const precheck = doc.jobs.precheck;
    const run = String((precheck.steps as Step[]).find((step) => step.name === "Validate required configuration")?.run);
    const checkout = {
      PUBLIC_PADDLE_CLIENT_TOKEN: "test_token",
      PUBLIC_PADDLE_PRICE_MAP: '{"pc_license_usd":"pri_usd"}',
    };
    const delivery = {
      ORIGIN_ENV_DELIVERY_UPLOAD_URL: "https://delivery.example.test/upload",
      ORIGIN_ENV_DELIVERY_CONTROL_TOKEN_SHA256: "a".repeat(64),
    };

    function validate(overrides: Record<string, string>) {
      const proc = Bun.spawnSync(["bash", "-c", run], {
        env: {
          PATH: process.env.PATH,
          ...Object.fromEntries(Object.keys(precheck.env).map((name) => [name, "configured"])),
          PADDLE_ENVIRONMENT: "sandbox",
          ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION: "",
          PUBLIC_PADDLE_CLIENT_TOKEN: "",
          PUBLIC_PADDLE_PRICE_MAP: "",
          ORIGIN_ENV_DELIVERY_UPLOAD_URL: "",
          ORIGIN_ENV_DELIVERY_CONTROL_TOKEN_SHA256: "",
          ...overrides,
        },
        stdout: "pipe",
      });
      return { code: proc.exitCode, stdout: proc.stdout.toString() };
    }

    test("预检读取与营销站一致的结账变量，并读取两项交付 secret", () => {
      const marketing = (doc.jobs.deploy.steps as Step[]).find((step) => step.env?.PUBLIC_PADDLE_PRICE_MAP);
      expect(precheck.env.PUBLIC_PADDLE_CLIENT_TOKEN).toBe(marketing?.env.PUBLIC_PADDLE_CLIENT_TOKEN);
      expect(precheck.env.PUBLIC_PADDLE_PRICE_MAP).toBe(marketing?.env.PUBLIC_PADDLE_PRICE_MAP);
      for (const name of Object.keys(delivery)) {
        expect(precheck.env[name]).toBe("${{ secrets." + name + " }}");
      }
    });

    test.each(["usd", "eur", "cny"])("%s 私有云许可可结账时，两项都空也拒绝发布", (currency) => {
      const result = validate({ ...checkout, PUBLIC_PADDLE_PRICE_MAP: JSON.stringify({ [`pc_license_${currency}`]: "pri_license" }) });
      expect(result.code).toBe(1);
      expect(result.stdout).toContain("Private-cloud checkout requires ORIGIN_ENV_DELIVERY_UPLOAD_URL and ORIGIN_ENV_DELIVERY_CONTROL_TOKEN_SHA256");
    });

    test("缺少任一交付配置或设为 UNSET 时拒绝发布", () => {
      for (const result of [
        validate({ ...checkout, ORIGIN_ENV_DELIVERY_UPLOAD_URL: delivery.ORIGIN_ENV_DELIVERY_UPLOAD_URL }),
        validate({ ...checkout, ...delivery, ORIGIN_ENV_DELIVERY_UPLOAD_URL: "UNSET" }),
      ]) {
        expect(result.code).toBe(1);
        expect(result.stdout).toContain("must be configured together");
      }
    });

    test("私有云许可可结账且两项交付配置齐全时放行", () => {
      expect(validate({ ...checkout, ...delivery }).code).toBe(0);
    });

    test("私有云许可不可结账时允许两项都空", () => {
      expect(validate({ ...checkout, PUBLIC_PADDLE_CLIENT_TOKEN: "" }).code).toBe(0);
      expect(validate({ ...checkout, PUBLIC_PADDLE_PRICE_MAP: '{"team_usd_annual":"pri_team"}' }).code).toBe(0);
      expect(validate({ ...checkout, PADDLE_ENVIRONMENT: "production", PUBLIC_PADDLE_CLIENT_TOKEN: "live_token" }).code).toBe(0);
    });

    test("正式开通读取与 origin 和营销站一致的开关", () => {
      const expression = "${{ vars.ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION }}";
      const origin = (load("deploy-origin.yml").jobs.origin.steps as Step[]).find((step) => step.env?.ALL_SECRETS);
      expect(precheck.env.ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION).toBe(expression);
      expect(origin?.env.ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION).toBe(expression);
      for (const workflow of [doc, load("release-frontend-recovery.yml")]) {
        const marketing = (workflow.jobs.deploy.steps as Step[]).find((step) => step.env?.PUBLIC_PADDLE_PRICE_MAP);
        expect(marketing?.env.PUBLIC_PADDLE_LIVE_AUTO_PROVISION).toBe(expression);
      }
    });

    test("正式开通拒绝非法值，开启时预检公司告警配置", () => {
      const live = { PADDLE_ENVIRONMENT: "production" };
      const noAlerts = { ORIGIN_ENV_OPS_ALERT_COMPANY_URL: "", ORIGIN_ENV_OPS_ALERT_COMPANY_KEY: "" };
      expect(validate({ ...live, ...noAlerts }).code).toBe(0);
      expect(validate({ ...live, ...noAlerts, ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION: "off" }).code).toBe(0);
      expect(validate({ ...live, ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION: "on" }).code).toBe(0);
      const invalid = validate({ ...live, ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION: "true" });
      expect(invalid.code).toBe(1);
      expect(invalid.stdout).toContain("ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION must be on or off");
      const missingAlerts = validate({ ...live, ...noAlerts, ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION: "on" });
      expect(missingAlerts.code).toBe(1);
      expect(missingAlerts.stdout).toContain("requires the company ops alert destination");
      expect(validate({ ...noAlerts, ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION: "on" }).code).toBe(0);
    });
  });

  test("自动发布验证严格要求 status=ok（D42 后 degraded 即真实降级）", () => {
    const verify = (doc.jobs.deploy.steps as Step[]).find((step) => step.name === "Verify production");
    expect(String(verify?.run ?? "")).toContain('jq -e \'.surrealdb == "up" and .status == "ok"\'');
  });

  test("所有非本地 uses 均为 owner/repo@<40 位小写 hex>", () => {
    for (const use of usesOf(doc)) {
      if (use.startsWith("./")) continue;
      expect(use).toMatch(/^[^/\s]+\/[^@\s]+@[0-9a-f]{40}$/);
    }
  });
});

describe("release-frontend-recovery.yml（前端定向恢复：锁内 barrier、绑定证据、生产写入前复核）", () => {
  const doc = load("release-frontend-recovery.yml");
  const deploySteps: Step[] = doc.jobs.deploy.steps ?? [];
  const deployNames = deploySteps.map((step) => String(step.name ?? ""));
  const indexOfStep = (prefix: string) => deployNames.findIndex((name) => name.startsWith(prefix));
  const stepNamed = (prefix: string): Step => {
    const index = indexOfStep(prefix);
    expect(index).toBeGreaterThanOrEqual(0);
    return deploySteps[index] as Step;
  };
  // 读取 GitHub 的步骤（唯一允许携带 GH_TOKEN 的步骤）。
  const GH_TOKEN_STEPS = [
    "Run frontend recovery gate",
    "Verify the release commit passed CI",
    "Wait for operator origin evidence",
    "Re-verify origin evidence and origin health",
  ];
  // 允许接触 secrets 的步骤：配置校验与三个 Cloudflare 写入步骤。
  const SECRET_STEPS = [
    "Validate production configuration",
    "Deploy Hono edge proxy",
    "Deploy application",
    "Deploy marketing site",
  ];

  test("on 仅包含 workflow_dispatch", () => {
    expect(onKeys(doc)).toEqual(["workflow_dispatch"]);
  });

  test("inputs 恰为 sha、evidence_pr、approval_ref、dry_run、hold_seconds；不再接受 origin_sha 或 origin_verified_at", () => {
    const inputs = doc.on.workflow_dispatch.inputs ?? {};
    expect(Object.keys(inputs).sort()).toEqual(["approval_ref", "dry_run", "evidence_pr", "hold_seconds", "sha"]);
    for (const name of ["sha", "evidence_pr", "approval_ref"]) {
      expect(inputs[name]?.required).toBe(true);
    }
    expect(JSON.stringify(doc)).not.toMatch(/origin_sha|origin_verified_at|ORIGIN_SHA|ORIGIN_VERIFIED_AT/);
  });

  test("inputs 含 dry_run（boolean，默认 false）与 hold_seconds（string，默认 \"0\"）", () => {
    const inputs = doc.on.workflow_dispatch.inputs ?? {};
    expect(inputs.dry_run?.type).toBe("boolean");
    expect(inputs.dry_run?.default).toBe(false);
    expect(inputs.hold_seconds?.type).toBe("string");
    expect(inputs.hold_seconds?.default).toBe("0");
  });

  test("顶层 permissions 为空对象；每个作业的权限只取 read", () => {
    expect(doc.permissions).toEqual({});
    for (const [, job] of jobsOf(doc)) {
      for (const value of Object.values(job.permissions ?? {})) {
        expect(value).toBe("read");
      }
    }
  });

  test("顶层 concurrency 为 production-release 且 cancel-in-progress 为 false", () => {
    expect(doc.concurrency?.group).toBe("production-release");
    expect(doc.concurrency?.["cancel-in-progress"]).toBe(false);
  });

  test("probe 只在 dry_run 时运行，不使用 environment 也不引用 secrets", () => {
    const probe = doc.jobs.probe;
    expect(probe).toBeDefined();
    expect(String(probe.if ?? "")).toContain("inputs.dry_run");
    expect(probe.environment).toBeUndefined();
    expect(JSON.stringify(probe)).not.toContain("secrets.");
  });

  test("hold_seconds 在 sleep 之前校验：0 放行，负数、非整数与超过 900 均拒绝", () => {
    const run = String(doc.jobs.probe.steps[0].run ?? "");
    expect(run.indexOf("-le 900")).toBeGreaterThan(-1);
    expect(run.indexOf("-le 900")).toBeLessThan(run.indexOf("sleep "));
    expect(runHoldCheck(run, "0")).toBe(0);
    expect(runHoldCheck(run, "901")).not.toBe(0);
    expect(runHoldCheck(run, "-1")).not.toBe(0);
    expect(runHoldCheck(run, "abc")).not.toBe(0);
  });

  test("validate 与 deploy 两个 job 都有 if 且包含 refs/heads/main，并排除 dry_run", () => {
    for (const name of ["validate", "deploy"]) {
      const job = doc.jobs[name];
      expect(job).toBeDefined();
      expect(String(job.if ?? "")).toContain("refs/heads/main");
      expect(String(job.if ?? "")).toContain("!inputs.dry_run");
    }
  });

  test("validate 不使用 environment、不引用 secrets；只运行只读准入门禁", () => {
    const validate = doc.jobs.validate;
    expect(validate.environment).toBeUndefined();
    expect(JSON.stringify(validate)).not.toContain("secrets.");
    const gate = validate.steps.find((step: Step) => step.name === "Run frontend recovery gate");
    expect(String(gate?.run ?? "")).toBe("bash scripts/deploy/frontend-recovery-gate.sh");
  });

  test("deploy 依赖 validate，使用 production environment，超时不少于 45 分钟（20 分钟等待 + 构建 + 写入）", () => {
    expect(needsOf(doc.jobs.deploy)).toContain("validate");
    expect(doc.jobs.deploy.environment?.name).toBe("production");
    expect(doc.jobs.deploy["timeout-minutes"]).toBeGreaterThanOrEqual(45);
  });

  test("deploy 的权限包含 issues 与 pull-requests 读取（证据评论与 PR 读取），不含写权限", () => {
    expect(doc.jobs.deploy.permissions).toEqual({
      checks: "read",
      contents: "read",
      issues: "read",
      "pull-requests": "read",
    });
  });

  test("作业级 env 不含 GH_TOKEN 或 secrets：令牌与凭证只放在需要它们的步骤", () => {
    for (const name of ["validate", "deploy"]) {
      const env = JSON.stringify(doc.jobs[name].env ?? {});
      expect(env).not.toContain("GH_TOKEN");
      expect(env).not.toContain("secrets.");
    }
  });

  test("GH_TOKEN 只出现在读取 GitHub 的四个步骤中，且四个步骤都携带它", () => {
    const carriers = stepsOf(doc)
      .filter(([, , step]) => step.env?.GH_TOKEN !== undefined)
      .map(([, , step]) => String(step.name));
    for (const name of carriers) {
      expect(GH_TOKEN_STEPS.some((prefix) => name.startsWith(prefix))).toBe(true);
    }
    expect(carriers.length).toBe(GH_TOKEN_STEPS.length);
  });

  test("secrets 只出现在配置校验与三个 Cloudflare 写入步骤；barrier、wait、verify 不接触 secrets", () => {
    const withSecrets = stepsOf(doc)
      .filter(([, , step]) => JSON.stringify(step).includes("secrets."))
      .map(([, , step]) => String(step.name));
    expect(withSecrets.length).toBeGreaterThan(0);
    for (const name of withSecrets) {
      expect(SECRET_STEPS.some((prefix) => name.startsWith(prefix))).toBe(true);
    }
    for (const prefix of ["Generate the in-lock origin barrier", "Wait for operator origin evidence", "Re-verify origin evidence"]) {
      expect(JSON.stringify(stepNamed(prefix))).not.toContain("secrets.");
    }
  });

  test("重跑被拒绝：deploy 在构建之前检查 GITHUB_RUN_ATTEMPT 必须为 1", () => {
    const refuse = stepNamed("Refuse reruns");
    expect(String(refuse.run ?? "")).toContain('"$GITHUB_RUN_ATTEMPT" != "1"');
    expect(indexOfStep("Refuse reruns")).toBeLessThan(indexOfStep("Build production sites"));
  });

  test("发布顺序：重跑检查 → Quality gate → 配置 → 根目录发布检出 → 构建 → tooling 检出 → barrier → wait → 复核 → 写入（edge、app、marketing）→ 验证", () => {
    const order = [
      "Refuse reruns",
      "Verify the release commit passed CI",
      "Validate production configuration",
      "Checkout the CI-approved commit",
      "Build production sites",
      "Checkout deploy tooling",
      "Generate the in-lock origin barrier",
      "Publish the origin barrier as a run artifact",
      "Wait for operator origin evidence",
      "Re-verify origin evidence",
      "Deploy Hono edge proxy",
      "Deploy application",
      "Deploy marketing site",
      "Verify production",
    ];
    const indices = order.map(indexOfStep);
    for (const index of indices) expect(index).toBeGreaterThanOrEqual(0);
    for (let i = 1; i < indices.length; i += 1) {
      expect(indices[i]).toBeGreaterThan(indices[i - 1]!);
    }
  });

  test("生产验证严格要求 status=ok；仅兼容 D42 前 ai-decision-model 单项降级", () => {
    const verify = stepNamed("Verify production");
    expect(String(verify.run ?? "")).toContain('jq -e \'.surrealdb == "up" and (.status == "ok" or (.status == "degraded" and .config.ok == false and .config.featuresMisconfigured == ["ai-decision-model"] and (.config | has("featuresOff") | not)))\'');
  });

  test("构建与写入步骤在仓库根目录执行（与 deploy-production 相同布局）；barrier、wait、verify 只从 tooling 检出的 scripts/deploy 执行", () => {
    for (const prefix of ["Build production sites", "Install exact pnpm", "Deploy Hono edge proxy", "Deploy application", "Deploy marketing site"]) {
      expect(stepNamed(prefix)["working-directory"]).toBeUndefined();
    }
    for (const prefix of ["Generate the in-lock origin barrier", "Wait for operator origin evidence", "Re-verify origin evidence"]) {
      const step = stepNamed(prefix);
      expect(step["working-directory"]).toBeUndefined();
      expect(String(step.run ?? "")).toContain("tooling/scripts/deploy/origin-verification.py");
      expect(String(step.run ?? "")).not.toContain("release/");
    }
  });

  test("tooling 检出固定为 github.sha、只取 scripts/deploy 并放入 tooling 目录；release 检出固定为 RELEASE_SHA、位于根目录", () => {
    const tooling = stepNamed("Checkout deploy tooling");
    expect(tooling.with?.ref).toBe("${{ github.sha }}");
    expect(tooling.with?.["sparse-checkout"]).toBe("scripts/deploy");
    expect(tooling.with?.path).toBe("tooling");
    const release = stepNamed("Checkout the CI-approved commit");
    expect(release.with?.ref).toBe("${{ env.RELEASE_SHA }}");
    expect(release.with?.path).toBeUndefined();
    expect(release.with?.clean).toBe(false);
  });

  test("deploy 作业只有一次根目录检出（发布提交）；它先于 tooling 检出，tooling 在构建之后、barrier 之前检出", () => {
    // actions/checkout 在目标目录没有 .git 时会清空整个目录（clean 不影响这一点），之后的根目录检出会删除 tooling/。
    const rootCheckouts = deploySteps.filter(
      (step) => String(step.uses ?? "").startsWith("actions/checkout") && step.with?.path === undefined,
    );
    expect(rootCheckouts.map((step) => String(step.name))).toEqual(["Checkout the CI-approved commit"]);
    const toolingIndex = indexOfStep("Checkout deploy tooling");
    expect(indexOfStep("Checkout the CI-approved commit")).toBeLessThan(toolingIndex);
    expect(indexOfStep("Build production sites")).toBeLessThan(toolingIndex);
    expect(toolingIndex).toBeLessThan(indexOfStep("Generate the in-lock origin barrier"));
  });

  test("barrier 在构建之后生成，写入作业摘要并保存到 RUNNER_TEMP", () => {
    const run = String(stepNamed("Generate the in-lock origin barrier").run ?? "");
    expect(run).toContain("origin-verification.py barrier");
    expect(run).toContain("$RUNNER_TEMP/origin-barrier.json");
    expect(run).toContain("$GITHUB_STEP_SUMMARY");
    expect(indexOfStep("Build production sites")).toBeLessThan(indexOfStep("Generate the in-lock origin barrier"));
  });

  test("barrier 前校验 tooling 脚本：缺失时失败，存在时通过", () => {
    const run = String(stepNamed("Generate the in-lock origin barrier").run ?? "");
    const guard = run.slice(run.indexOf("test -f"), run.indexOf("python3 tooling/scripts/deploy/origin-verification.py barrier"));
    expect(guard).toContain("tooling/scripts/deploy/origin-verification.py");
    const dir = mkdtempSync(join(tmpdir(), "tooling-guard-"));
    try {
      expect(runIn(dir, guard)).not.toBe(0);
      mkdirSync(join(dir, "tooling/scripts/deploy"), { recursive: true });
      writeFileSync(join(dir, "tooling/scripts/deploy/origin-verification.py"), "");
      expect(runIn(dir, guard)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("barrier 写好后发出单行 notice（仅作业结束后可读，运行中的通道是 artifact）：位于 barrier 步骤内、wait 步骤之前", () => {
    const run = String(stepNamed("Generate the in-lock origin barrier").run ?? "");
    expect(run.split("\n").filter((line) => line.includes("::notice"))).toHaveLength(1);
    expect(run.indexOf("origin-verification.py barrier")).toBeLessThan(run.indexOf("::notice"));
    expect(indexOfStep("Generate the in-lock origin barrier")).toBeLessThan(indexOfStep("Wait for operator origin evidence"));
  });

  test("barrier notice 实际执行：文件存在时输出单行 workflow command，消息即 barrier JSON；文件缺失时失败", () => {
    const run = String(stepNamed("Generate the in-lock origin barrier").run ?? "");
    const lines = run.split("\n");
    const start = lines.findIndex((line) => line.includes("barrier_compact="));
    const end = lines.findIndex((line) => line.includes("::notice"));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const notice = lines.slice(start, end + 1).join("\n");
    const barrier = {
      generated_at: "2026-10-19T06:14:52Z",
      nonce: "0123456789abcdef0123456789abcdef",
      repo: "MainListActivity/surreal_ck",
      run_attempt: "1",
      run_id: "39208693272",
      target_sha: "50663e3a6c89ee9a61a25eddf334a682c445bee1",
      tooling_sha: "0f26fbf919db18b68e98e66bab47ff60395ce7c1",
      workflow_ref: "MainListActivity/surreal_ck/.github/workflows/release-frontend-recovery.yml@refs/heads/main",
    };
    const dir = mkdtempSync(join(tmpdir(), "barrier-notice-"));
    try {
      expect(runCapture(dir, notice, { RUNNER_TEMP: dir }).code).not.toBe(0);
      writeFileSync(join(dir, "origin-barrier.json"), `${JSON.stringify(barrier, null, 2)}\n`);
      const result = runCapture(dir, notice, { RUNNER_TEMP: dir });
      expect(result.code).toBe(0);
      const prefix = "::notice title=origin-verification-barrier::";
      expect(result.stdout.startsWith(prefix)).toBe(true);
      expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
      expect(JSON.parse(result.stdout.slice(prefix.length))).toEqual(barrier);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("barrier artifact 上传：位于 barrier 之后、wait 之前；名称含 run id 与 attempt；路径为 barrier 文件；缺失即失败；同名不覆盖；保留 1 天", () => {
    const upload = stepNamed("Publish the origin barrier as a run artifact");
    expect(indexOfStep("Publish the origin barrier as a run artifact")).toBeGreaterThan(indexOfStep("Generate the in-lock origin barrier"));
    expect(indexOfStep("Publish the origin barrier as a run artifact")).toBeLessThan(indexOfStep("Wait for operator origin evidence"));
    expect(upload.uses).toBe("actions/upload-artifact@bbbca2ddaa5d8feaa63e36b76fdaad77386f024f");
    expect(upload.with?.name).toBe("origin-barrier-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(upload.with?.path).toBe("${{ runner.temp }}/origin-barrier.json");
    expect(upload.with?.["if-no-files-found"]).toBe("error");
    expect(upload.with?.overwrite).toBe(false);
    expect(upload.with?.["retention-days"]).toBe(1);
  });

  test("barrier artifact 上传步骤不携带 GH_TOKEN、secrets 或额外环境变量", () => {
    const upload = stepNamed("Publish the origin barrier as a run artifact");
    expect(JSON.stringify(upload)).not.toContain("GH_TOKEN");
    expect(JSON.stringify(upload)).not.toContain("secrets.");
    expect(upload.env).toBeUndefined();
  });

  test("barrier artifact 名称与 origin-verification.py 的 artifact_name 格式一致（origin-barrier-<run>-<attempt>）", () => {
    const script = readFileSync(join(import.meta.dir, "../../../scripts/deploy/origin-verification.py"), "utf8");
    expect(script).toContain('"origin-barrier-%s-%s"');
    expect(stepNamed("Publish the origin barrier as a run artifact").with?.name).toBe(
      "origin-barrier-${{ github.run_id }}-${{ github.run_attempt }}",
    );
  });

  test("CI 不读取 artifact：wait 与写入前的 verify 仍只以本作业生成的 barrier 文件为准", () => {
    for (const prefix of ["Wait for operator origin evidence", "Re-verify origin evidence"]) {
      expect(String(stepNamed(prefix).run ?? "")).not.toContain("artifact");
    }
  });

  test("wait 有界（--timeout 1200）且只读真实评论：不接受 --comments-json", () => {
    const run = String(stepNamed("Wait for operator origin evidence").run ?? "");
    expect(run).toContain("origin-verification.py wait");
    expect(run).toContain("--timeout 1200");
    expect(run).toContain('--approvers "$RELEASE_APPROVER_LOGINS"');
    expect(run).toContain('--approval-ref "$APPROVAL_REF"');
    expect(run).not.toContain("--comments-json");
  });

  test("写入前复核：先 verify 再检查 origin 健康，且只读真实评论", () => {
    const run = String(stepNamed("Re-verify origin evidence").run ?? "");
    expect(run).toContain("origin-verification.py verify");
    expect(run.indexOf("origin-verification.py verify")).toBeLessThan(run.indexOf("https://l.maplayer.top/health"));
    expect(run).not.toContain("--comments-json");
  });

  test("重跑检查与 wait/verify 使用的审批人与证据 PR 均来自输入，审批人列表取自仓库变量", () => {
    for (const name of ["validate", "deploy"]) {
      expect(doc.jobs[name].env?.RELEASE_APPROVER_LOGINS).toBe("${{ vars.RELEASE_APPROVER_LOGINS }}");
      expect(doc.jobs[name].env?.EVIDENCE_PR).toBe("${{ inputs.evidence_pr }}");
      expect(doc.jobs[name].env?.APPROVAL_REF).toBe("${{ inputs.approval_ref }}");
    }
  });

  test("固定版本：bun-version 1.3.11、pnpm@10.32.1、wrangler@4.135.0", () => {
    const steps = stepsOf(doc).map(([, , step]) => step);
    expect(steps.some((step) => step.with?.["bun-version"] === "1.3.11")).toBe(true);
    const runs = runsOf(doc).join("\n");
    expect(runs).toContain("pnpm@10.32.1");
    expect(runs).toContain("wrangler@4.135.0");
  });

  test("生产和定向恢复共用正式域名构建身份检查，成功后才写回执", () => {
    const steps = load("deploy-production.yml").jobs.deploy.steps as Step[];
    const index = steps.findIndex(step => step.name === "Verify production");
    expect(index).toBeGreaterThan(-1);
    expect(index).toBeLessThan(steps.findIndex(step => step.name === "Write the release receipt"));
    expect(steps[index]?.run).toContain("bash scripts/deploy/verify-pages-release.sh");
    expect(stepNamed("Verify production").run).toContain("bash tooling/scripts/deploy/verify-pages-release.sh");
    for (const verify of [steps[index], stepNamed("Verify production")]) {
      expect(verify?.env.EXPECTED_DEPLOYMENT_ID).toBe("${{ github.run_id }}-${{ github.run_attempt }}");
    }
  });

  test("Pages 旧版本、同提交旧构建和非法响应不能通过，有限重试允许晚到的正确版本", () => {
    const probe = (responses: string[]) => {
      const result = Bun.spawnSync(["bash", "-c", `
        sleep() { :; }
        curl() {
          [[ "$*" == *"https://l.maplayer.top/runtime-version.json?"* ]] || return 1
          IFS= read -r line && echo "$line"
        }
        source "$1"
      `, "test", join(WORKFLOWS, "../../scripts/deploy/verify-pages-release.sh")], {
        env: { ...process.env, RELEASE_SHA: "new", EXPECTED_DEPLOYMENT_ID: "10-2" },
        stdin: Buffer.from(responses.join("\n") + "\n"),
      });
      return { code: result.exitCode, output: result.stdout.toString() };
    };
    const stale = ['{"sha":"old","deploymentId":"10-2"}', '{"sha":"new","deploymentId":"10-1"}', "invalid"];
    const failed = probe(stale);
    expect(failed.code).toBe(1);
    expect(failed.output).toContain("30/30");
    expect(failed.output).toContain("::error::");
    const recovered = probe([...stale, '{"sha":"new","deploymentId":"10-2"}']);
    expect(recovered.code).toBe(0);
    expect(recovered.output).toContain("attempt 4");
  });

  test("任何 run 或 uses 中都不出现 ssh、scp、origin-release、systemctl", () => {
    const text = [...runsOf(doc), ...usesOf(doc)];
    for (const item of text) {
      for (const forbidden of ["ssh", "scp", "origin-release", "systemctl"]) {
        expect(item).not.toContain(forbidden);
      }
    }
  });

  test("所有非本地 uses 均为 owner/repo@<40 位小写 hex>", () => {
    for (const use of usesOf(doc)) {
      if (use.startsWith("./")) continue;
      expect(use).toMatch(/^[^/\s]+\/[^@\s]+@[0-9a-f]{40}$/);
    }
  });
});

describe("发布入口共用顶层发布锁（跨入口互斥的唯一机制）", () => {
  const ENTRIES = ["deploy-production.yml", "deploy-origin-manual.yml", "release-frontend-recovery.yml"] as const;

  test("Deploy production、Deploy origin (manual)、Frontend recovery 的顶层 concurrency 组名相同，均为 production-release 且不取消进行中的运行", () => {
    for (const file of ENTRIES) {
      const concurrency = load(file).concurrency;
      expect(concurrency?.group).toBe("production-release");
      expect(concurrency?.["cancel-in-progress"]).toBe(false);
    }
  });

  test("被调用的 deploy-origin.yml 不设顶层 concurrency，origin 作业保持 job 级 production-origin", () => {
    const doc = load("deploy-origin.yml");
    expect(doc.concurrency).toBeUndefined();
    expect(doc.jobs.origin.concurrency?.group).toBe("production-origin");
  });

  test("没有任何入口仍使用旧的顶层组名 production", () => {
    for (const file of FILES) {
      expect(load(file).concurrency?.group).not.toBe("production");
    }
  });
});

describe("frontend-barrier-artifact-probe.yml（无生产环境的只读探针：合成 barrier 的 artifact 通道）", () => {
  const PROBE_FILE = "frontend-barrier-artifact-probe.yml";
  const doc = load(PROBE_FILE);
  const text = readFileSync(join(WORKFLOWS, PROBE_FILE), "utf8");
  const steps: Step[] = doc.jobs.publish.steps ?? [];
  const find = (prefix: string): Step => {
    const step = steps.find((candidate) => String(candidate.name ?? "").startsWith(prefix));
    expect(step).toBeDefined();
    return step as Step;
  };

  test("on 为本线分支推送（路径受限）与 workflow_dispatch；hold_seconds 为字符串且默认 \"600\"", () => {
    expect(onKeys(doc).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(doc.on.push.branches).toEqual(["lane/c11970f4-frontend-barrier-artifact"]);
    expect(doc.on.push.paths).toEqual([
      ".github/workflows/frontend-barrier-artifact-probe.yml",
      "scripts/deploy/origin-verification.py",
    ]);
    const inputs = doc.on.workflow_dispatch.inputs ?? {};
    expect(inputs.hold_seconds?.type).toBe("string");
    expect(inputs.hold_seconds?.default).toBe("600");
  });

  test("顶层 permissions 为空对象；作业只取 contents 读取", () => {
    expect(doc.permissions).toEqual({});
    expect(doc.jobs.publish.permissions).toEqual({ contents: "read" });
  });

  test("不使用 environment，不引用 secrets，不加入 production-release 发布锁", () => {
    for (const [, job] of jobsOf(doc)) expect(job.environment).toBeUndefined();
    expect(text).not.toContain("secrets.");
    expect(doc.concurrency).toBeUndefined();
    expect(text).not.toContain("production-release");
  });

  test("不含任何生产写入或 origin 相关命令", () => {
    const surface = [...runsOf(doc), ...usesOf(doc)].join("\n");
    for (const forbidden of ["wrangler", "ssh", "scp", "systemctl", "origin-release", "deploy-origin", "CLOUDFLARE", "pages deploy"]) {
      expect(surface).not.toContain(forbidden);
    }
  });

  test("所有非本地 uses 均为 owner/repo@<40 位小写 hex>", () => {
    for (const use of usesOf(doc)) {
      if (use.startsWith("./")) continue;
      expect(use).toMatch(/^[^/\s]+\/[^@\s]+@[0-9a-f]{40}$/);
    }
  });

  test("hold 窗口在 sleep 之前校验：60 与 900 放行，0、59、901、1000、负数、非整数均拒绝", () => {
    const validate = find("Validate the hold window");
    const hold = find("Hold the job open");
    expect(steps.indexOf(validate)).toBeLessThan(steps.indexOf(hold));
    const run = String(validate.run ?? "");
    expect(runHoldCheck(run, "60")).toBe(0);
    expect(runHoldCheck(run, "900")).toBe(0);
    for (const bad of ["0", "59", "901", "1000", "-1", "abc"]) {
      expect(runHoldCheck(run, bad)).not.toBe(0);
    }
  });

  test("合成 barrier 与正式发布使用同一生成入口（origin-verification.py barrier）", () => {
    expect(String(find("Generate the synthetic barrier").run ?? "")).toContain("scripts/deploy/origin-verification.py barrier");
  });

  test("发布、回读、比较与保持运行的顺序：上传 → 回读 → cmp 逐字节比较 → sleep", () => {
    const upload = steps.indexOf(find("Publish the synthetic barrier as a run artifact"));
    const readback = steps.indexOf(find("Read the artifact back"));
    const compare = steps.indexOf(find("Compare the read-back bytes"));
    const hold = steps.indexOf(find("Hold the job open"));
    expect(upload).toBeLessThan(readback);
    expect(readback).toBeLessThan(compare);
    expect(compare).toBeLessThan(hold);
    expect(String(find("Compare the read-back bytes").run ?? "")).toContain("cmp ");
  });

  test("制品名称、保留与覆盖设置与正式发布完全一致（fetch 按同一名称取回）", () => {
    const releaseSteps = load("release-frontend-recovery.yml").jobs.deploy.steps as Step[];
    const releaseUpload = releaseSteps.find((step) =>
      String(step.name ?? "").startsWith("Publish the origin barrier as a run artifact"),
    );
    const probeUpload = find("Publish the synthetic barrier as a run artifact");
    expect(probeUpload.with?.name).toBe(releaseUpload?.with?.name);
    for (const key of ["if-no-files-found", "retention-days", "overwrite", "include-hidden-files"]) {
      expect(probeUpload.with?.[key]).toBe(releaseUpload?.with?.[key]);
    }
  });

  test("固定版本：upload-artifact 与正式发布相同（v7.0.0），download-artifact 为仓库已用的 v8.0.1", () => {
    expect(find("Publish the synthetic barrier as a run artifact").uses).toBe(
      "actions/upload-artifact@bbbca2ddaa5d8feaa63e36b76fdaad77386f024f",
    );
    expect(find("Read the artifact back").uses).toBe("actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c");
  });
});

describe("native-quota-release-acceptance.yml", () => {
  const doc = load("native-quota-release-acceptance.yml");
  const jq = Bun.which("jq");

  test.skipIf(!jq && !process.env.CI).each(["tikv", "rocksdb"])("用 jq 为 %s 生成签名前的验收回执", (backend) => {
    expect(jq, "运行验收回执测试需要 jq：https://jqlang.org/download/").not.toBeNull();
    const step = stepsOf(doc).find(([, , step]) => step.name === "Create and keyless-sign downstream acceptance statement")?.[2];
    expect(typeof step?.run).toBe("string");

    const dir = mkdtempSync(join(tmpdir(), "acceptance-statement-"));
    try {
      mkdirSync(join(dir, "candidate"));
      writeFileSync(join(dir, "candidate/verified-identity.json"), JSON.stringify({ backend }));
      const result = runCapture(dir, `cosign() { test "$1" = sign-blob; }\n${step?.run}`, {
        GITHUB_REPOSITORY: "MainListActivity/surreal_ck",
        GITHUB_RUN_ID: "1",
        GITHUB_SHA: "a".repeat(40),
        SIGNATURE_POLICY: "verify_keyless",
      });
      expect(result.code).toBe(0);
      const { decision, evidence } = JSON.parse(readFileSync(join(dir, "surreal-ck-native-quota-acceptance.json"), "utf8"));
      expect(decision).toBe("accepted");
      expect(evidence.backend).toBe(backend);
      expect(evidence.scenarios).toContain("legacy_cleanup");
      expect(evidence.scenarios.includes("test_kit_provisioning")).toBe(backend === "tikv");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("vanilla 映射、健康探测和负对照 URL 使用同一隔离端口", () => {
    const steps = stepsOf(doc).map(([, , step]) => step);
    const start = steps.find((step) => step.name === "Start vanilla negative control");
    const gates = steps.find((step) => step.name === "Run complete application gates");
    const port = String(start?.run ?? "").match(/-p (\d+):8000\b/)?.[1];
    expect(port).toBeDefined();
    expect(start?.run).toContain(`http://127.0.0.1:${port}/health`);
    expect(gates?.env?.NATIVE_QUOTA_E2E_VANILLA_URL).toBe(`ws://127.0.0.1:${port}/rpc`);

    const root = join(import.meta.dir, "../../..");
    const files = new Bun.Glob("{server,shared,web,ops,marketing,scripts}/**/*.{test,spec}.{ts,js,mjs,py}");
    const conflicts = [...files.scanSync({ cwd: root, onlyFiles: true })].filter((file) =>
      !file.split("/").includes("node_modules") &&
      new RegExp(`\\b${port}\\b`).test(readFileSync(join(root, file), "utf8")),
    );
    expect(conflicts).toEqual([]);
  });
});

describe("production-public-surface-probe.yml（生产外部拨测）", () => {
  const doc = load("production-public-surface-probe.yml");
  const job = doc.jobs.probe;

  test("每 15 分钟兜底 schedule，且保留手动告警链路演练入口", () => {
    expect(doc.on.schedule).toEqual([{ cron: "7/15 * * * *" }]);
    expect(doc.on.workflow_dispatch.inputs.validate_alert_path?.type).toBe("boolean");
    expect(doc.on.workflow_dispatch.inputs.validate_alert_path?.default).toBe(false);
  });

  test("顶层 permissions 为空；probe 只读 contents/actions，使用 production environment", () => {
    expect(doc.permissions).toEqual({});
    expect(job.permissions).toEqual({ actions: "read", contents: "read" });
    expect(job.environment?.name).toBe("production");
  });

  test("并发锁防止状态竞态，且不取消进行中拨测", () => {
    expect(doc.concurrency).toEqual({ group: "production-external-probe-public-surface", "cancel-in-progress": false });
  });

  test("状态使用唯一 key 保存、前缀恢复；演练不写真实状态", () => {
    const steps = job.steps as Step[];
    const restore = steps.find((step) => String(step.uses ?? "").startsWith("actions/cache/restore@"));
    const save = steps.find((step) => String(step.uses ?? "").startsWith("actions/cache/save@"));
    expect(restore?.with?.path).toBe("${{ runner.temp }}/probe-public-v2/state.json");
    expect(save?.with?.path).toBe("${{ runner.temp }}/probe-public-v2/state.json");
    expect(restore?.with?.key).toBe("production-external-probe-gates-v2-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(save?.with?.key).toBe(restore?.with?.key);
    expect(restore?.with?.["restore-keys"]).toContain("production-external-probe-gates-v2-");
    expect(save?.if).toContain("inputs.validate_alert_path != true");
    expect(save?.if).toContain("github.event.inputs.validate_alert_path != 'true'");
  });

  test("workflow_dispatch 的 boolean 输入同时兼容 UI boolean 与 API 字符串 true", () => {
    const probe = (job.steps as Step[]).find((step) => step.name === "Probe production");
    const expression = String(probe?.env?.PROBE_VALIDATE_ALERT_PATH);
    expect(expression).toContain("inputs.validate_alert_path == true");
    expect(expression).toContain("github.event.inputs.validate_alert_path == 'true'");
  });

  test("告警经 #524 的 origin SSH/host sck-ops-alert 路径，不在 runner 直连公司库或引入个人通知", () => {
    const steps = job.steps as Step[];
    const ssh = steps.find((step) => step.name === "Configure SSH");
    const probe = steps.find((step) => step.name === "Probe production");
    const cleanup = steps.find((step) => step.name === "Remove SSH key");
    expect(ssh?.env?.SSH_KEY).toBe("${{ secrets.ORIGIN_SSH_KEY || secrets.SSH_KEY }}");
    expect(ssh?.env?.ORIGIN_KNOWN_HOSTS).toBe("${{ vars.ORIGIN_KNOWN_HOSTS }}");
    expect(job.env?.ORIGIN_HOST).toBe("${{ vars.ORIGIN_HOST }}");
    expect(job.env?.ORIGIN_USER).toBe("${{ vars.ORIGIN_USER }}");
    expect(String(ssh?.run)).toContain("StrictHostKeyChecking yes");
    expect(String(ssh?.run)).toContain("Host origin");
    expect(String(probe?.run)).toBe("python3 scripts/production-probe.py");
    expect(probe?.env?.OPS_ALERT_COMPANY_URL).toBeUndefined();
    expect(probe?.env?.OPS_ALERT_COMPANY_KEY).toBeUndefined();
    expect(cleanup?.if).toBe("always()");
    expect(JSON.stringify(doc)).not.toMatch(/slack|boss|webhook|个人/iu);
  });

  test("所有非本地 uses 均为 owner/repo@<40 位小写 hex>", () => {
    for (const use of usesOf(doc)) {
      if (use.startsWith("./")) continue;
      expect(use).toMatch(/^[^/\s]+\/[^@\s]+@[0-9a-f]{40}$/);
    }
  });
});

describe("工作流文件集合", () => {
  test("所有契约文件都可被解析且为对象", () => {
    for (const file of FILES) {
      expect(typeof load(file)).toBe("object");
    }
  });
});
