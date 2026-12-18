import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const uid = "12345678-1234-4321-abcd-123456789abc";
const marker = "SYNTHETIC_PROVIDER_DIAGNOSTIC";
const script = fileURLToPath(new URL("./ensure-rum-d1.sh", import.meta.url));
const config = '{\n  "name": "surreal-ck-hono-edge",\n  "main": "cloudflare/edge-proxy.ts"\n}\n';

for (const mode of ["existing", "upgrade", "create", "create-failure", "schema-failure", "pragma-invalid", "alter-failure"]) {
  test(`RUM bootstrap projects no IDs or provider error text (${mode})`, () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "rum-d1-test-"));
    try {
      writeFileSync(path.join(dir, "wrangler.jsonc"), config);
      writeFileSync(path.join(dir, "pnpm"), `#!/bin/bash
case "$*" in
  *"d1 list"*)
    case "$MODE" in create*) echo '[]';; *) echo '[{"name":"sck-rum","uuid":"${uid}"}]';; esac ;;
  *"d1 create"*)
    echo '${marker} ${uid}'
    [[ "$MODE" != create-failure ]] ;;
  *"PRAGMA table_info"*)
    if [[ "$MODE" == pragma-invalid ]]; then
      echo '${marker}'
    elif [[ "$MODE" == upgrade ]]; then
      echo '[{"success":true,"results":[{"name":"syn"}]}]'
    elif [[ "$MODE" == alter-failure ]]; then
      echo '[{"success":true,"results":[{"name":"id"}]}]'
    else
      echo '[{"success":true,"results":[{"name":"syn"},{"name":"release"}]}]'
    fi ;;
  *"ALTER TABLE"*)
    if [[ "$MODE" == upgrade && "$*" == *"ALTER TABLE rum_vital ADD COLUMN release TEXT" ]]; then touch added; exit 0; fi
    echo '${marker} ${uid}' >&2; exit 1 ;;
  *"d1 execute"*)
    echo '${marker} ${uid}'; echo '${marker}' >&2
    [[ "$MODE" != schema-failure ]] ;;
  *) exit 3 ;;
esac
`, { mode: 0o700 });
      const job = spawnSync("bash", [script], {
        cwd: dir,
        env: { PATH: dir + path.delimiter + process.env.PATH, MODE: mode },
        encoding: "utf8",
      });
      assert.equal(job.status, 0);
      const log = job.stdout + job.stderr;
      assert.doesNotMatch(log, new RegExp(`${uid}|${marker}`));
      const rendered = readFileSync(path.join(dir, "wrangler.deploy.jsonc"), "utf8");
      if (mode === "existing" || mode === "create" || mode === "upgrade") {
        if (mode === "upgrade") assert.equal(readFileSync(path.join(dir, "added"), "utf8"), "");
        assert.match(log, /RUM D1 bootstrap ok/);
        assert.equal(JSON.parse(rendered).d1_databases[0].database_id, uid);
      } else {
        assert.match(log, /fallback config/);
        assert.equal(rendered, config);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("edge deploy workflow owns the diagnostic output on success and failure", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/deploy-production.yml", import.meta.url), "utf8");
  const block = workflow.match(/      - name: Deploy Hono edge proxy\n([\s\S]*?)\n      - name: Deploy application/);
  assert.ok(block);
  const body = block[1].split("        run: |\n")[1]?.split("\n").map(line => line.slice(10)).join("\n");
  assert.ok(body);
  const dir = mkdtempSync(path.join(os.tmpdir(), "rum-edge-deploy-test-"));
  try {
    // Exercise the actual workflow step with local commands only.
    const fixture = path.join(dir, "scripts/ci");
    mkdirSync(fixture, { recursive: true });
    writeFileSync(path.join(fixture, "ensure-rum-d1.sh"), "exit 0\n");
    writeFileSync(path.join(fixture, "wrangler-production.sh"),
      readFileSync(new URL("./wrangler-production.sh", import.meta.url)));
    writeFileSync(path.join(dir, "pnpm"), `#!/bin/bash\necho '${marker} ${uid}'\necho '${marker}' >&2\nexit "$MODE"\n`, { mode: 0o700 });
    for (const mode of [0, 1]) {
      const job = spawnSync("bash", ["-e", "-c", body], {
        cwd: dir,
        env: { PATH: dir + path.delimiter + process.env.PATH, MODE: String(mode) },
        encoding: "utf8",
      });
      assert.equal(job.status, mode);
      assert.equal(job.stderr, "");
      assert.equal(job.stdout.trim(), mode === 0 ? "stage=hono_edge_deploy status=ok" : "::error::stage=hono_edge_deploy status=failed");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
