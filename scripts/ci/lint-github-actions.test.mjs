import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { lintAll, lintProjection, projectComposite, runLint, trackedFiles } from "./lint-github-actions.mjs";

const binary = process.env.ACTIONLINT_BINARY;
if (!binary) throw new Error("ACTIONLINT_BINARY must name the verified fixed executable");
const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const actionPath = ".github/actions/example/action.yml";
const valid = {
  name: "Example", description: "Synthetic action metadata",
  inputs: { greeting: { description: "Synthetic value", required: true } },
  outputs: { note: { description: "Synthetic result", value: "${{ steps.first.outputs.note }}" } },
  runs: {
    using: "composite",
    steps: [{ id: "first", shell: "bash", env: { GREETING: "${{ inputs.greeting }}" },
      run: 'printf "note=%s\\n" "$GREETING" >> "$GITHUB_OUTPUT"' }],
  },
};
const validWorkflow = {
  name: "Synthetic workflow", on: { push: {} },
  jobs: { check: { "runs-on": "ubuntu-24.04", steps: [{ run: "echo synthetic" }] } },
};

function fixture(action = valid, workflow = validWorkflow) {
  const root = mkdtempSync(join(tmpdir(), "actionlint-fixture-"));
  dirs.push(root);
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  mkdirSync(join(root, ".github/actions/example"), { recursive: true });
  writeFileSync(join(root, actionPath), JSON.stringify(action, null, 2));
  writeFileSync(join(root, ".github/workflows/check.yml"), JSON.stringify(workflow, null, 2));
  for (const args of [["init","-q"], ["add",".github"]])
    expect(spawnSync("git", args, { cwd: root }).status).toBe(0);
  return root;
}

test("actual actionlint rejects a runner context at job-level env (422 regression)", () => {
  const workflow = structuredClone(validWorkflow);
  workflow.jobs.check.env = { REPORT: "${{ runner.temp }}/report" };
  const root = fixture(valid, workflow);
  const result = runLint(binary, root, [".github/workflows/check.yml"]);
  expect(result.status).not.toBe(0);
  expect(result.output).toContain("runner");
  expect(result.output).toContain("context");
});

test("all tracked workflows and an otherwise unreferenced composite pass", () => {
  const root = fixture();
  expect(trackedFiles(root)).toEqual({ workflows: [".github/workflows/check.yml"], actions: [actionPath] });
  expect(lintAll(binary, root)).toBe(true);
});

test("actual composite projection catches unknown input in a real step", () => {
  const action = structuredClone(valid);
  action.runs.steps[0].env.GREETING = "${{ inputs.missing }}";
  const root = fixture(action);
  const result = lintProjection(binary, root, projectComposite(actionPath, action));
  expect(result.status).not.toBe(0);
  expect(result.output).toContain("missing");
});

test("native actionlint checks metadata of an otherwise unreferenced composite", () => {
  const action = structuredClone(valid);
  delete action.description;
  const root = fixture(action);
  expect(lintAll(binary, root)).toBe(false);
});

test("composite run requires an explicit shell; a workflow-only projection must not hide that", () => {
  const action = structuredClone(valid);
  delete action.runs.steps[0].shell;
  expect(() => projectComposite(actionPath, action)).toThrow("run step requires shell");
});

test("composite rejects unavailable secrets context, but accepts quoted literal text", () => {
  const action = structuredClone(valid);
  action.runs.steps[0].env.GREETING = "${{ secrets.SYNTHETIC }}";
  expect(() => projectComposite(actionPath, action)).toThrow("secrets context");
  action.runs.steps[0].env.GREETING = "${{ 'secrets.SYNTHETIC' }}";
  expect(projectComposite(actionPath, action)).not.toBeNull();
});
