import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const script = new URL("./claims-portal-artifact-guard.mjs", import.meta.url).pathname;

test("clean screenshot and summary artifacts pass", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claims-portal-"));
  await writeFile(join(dir, "summary.json"), JSON.stringify({ checks: [{ name: "x", result: "通过" }] }));
  await writeFile(join(dir, "claims-portal-full-375.png"), Buffer.from([137, 80, 78, 71]));
  await exec(process.execPath, [script, dir]);
});

test("URL token or email in artifact fails closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claims-portal-"));
  await writeFile(join(dir, "summary.json"), '{"value":"https://l.maplayer.top/claims/secret"}');
  await assert.rejects(exec(process.execPath, [script, dir]));
});

test("non-whitelisted artifact fails closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claims-portal-"));
  await writeFile(join(dir, "summary.json"), "{}");
  await writeFile(join(dir, "trace.zip"), Buffer.from([1, 2, 3]));
  await assert.rejects(exec(process.execPath, [script, dir]));
});

test("missing artifact directory reports clear message without raw ENOENT stack", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claims-portal-"));
  const missing = join(dir, "does-not-exist");
  let stderr = "";
  let code = 0;
  try {
    await exec(process.execPath, [script, missing]);
  } catch (error) {
    code = error.code ?? 1;
    stderr = String(error.stderr ?? "");
  }
  assert.equal(code, 1);
  assert.match(stderr, /artifact directory does not exist/);
  assert.doesNotMatch(stderr, /ENOENT: no such file or directory, scandir/);
});

test("empty artifact directory reports clear message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claims-portal-"));
  let stderr = "";
  let code = 0;
  try {
    await exec(process.execPath, [script, dir]);
  } catch (error) {
    code = error.code ?? 1;
    stderr = String(error.stderr ?? "");
  }
  assert.equal(code, 1);
  assert.match(stderr, /artifact directory is empty/);
});

test("credential values in summary fail closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claims-portal-"));
  await writeFile(join(dir, "summary.json"), '{"note":"synthetic-secret-value"}');
  await assert.rejects(
    exec(process.execPath, [script, dir], {
      env: { ...process.env, QA_PORTAL_PASSWORD: "synthetic-secret-value" },
    }),
  );
});
