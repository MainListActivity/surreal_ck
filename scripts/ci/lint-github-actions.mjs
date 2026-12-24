import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Only actionlint's own fixed-version rules. ShellCheck and pyflakes are
// optional, separate executables that are not pinned by this gate.
const flags = ["-no-color", "-oneline", "-shellcheck=", "-pyflakes="];
const yamlFile = /\.ya?ml$/;

function check(condition, problem) {
  if (!condition) throw new Error(problem);
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function trackedFiles(root) {
  const git = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  check(git.status === 0, "Cannot enumerate tracked workflows and action definitions");
  const paths = git.stdout.split("\0").filter(Boolean).sort();
  return {
    workflows: paths.filter(p => p.startsWith(".github/workflows/") && yamlFile.test(p)),
    actions: paths.filter(p => /(^|\/)action\.ya?ml$/.test(p)),
  };
}

// Workflow projections have a secrets context that composite actions lack.
// Check the actual composite's expressions before passing its steps to
// actionlint. Ignore quoted expression literals, not actual context accesses.
function rejectUnavailableSecrets(value, location, bareIf = false) {
  if (typeof value === "string") {
    const expressions = [...value.matchAll(/\$\{\{\s*((?:'(?:[^']|'')*'|[^'])+?)\s*\}\}/g)].map(m => m[1]);
    if (bareIf && expressions.length === 0) expressions.push(value);
    for (const expression of expressions) {
      const unquoted = expression.replace(/'(?:[^']|'')*'/g, "''");
      check(!/(^|[^\w.-])secrets(?=$|[^\w-])/i.test(unquoted),
        location + ": composite actions must receive secrets explicitly as inputs; secrets context is unavailable");
    }
  } else if (Array.isArray(value)) {
    value.forEach((entry, i) => rejectUnavailableSecrets(entry, location + "[" + i + "]"));
  } else if (record(value)) {
    for (const [key, entry] of Object.entries(value))
      rejectUnavailableSecrets(entry, location + "." + key, key === "if");
  }
}

export function projectComposite(file, action) {
  check(record(action) && record(action.runs), file + ": missing action runs mapping");
  if (action.runs.using !== "composite") return null;
  check(Array.isArray(action.runs.steps) && action.runs.steps.length > 0,
    file + ": composite steps must be a nonempty sequence");
  check(record(action.inputs ?? {}), file + ": invalid inputs map");
  check(record(action.outputs ?? {}), file + ": invalid outputs map");
  rejectUnavailableSecrets(action, file);
  const inputs = {};
  const invocationInputs = {};
  for (const [name, definition] of Object.entries(action.inputs ?? {})) {
    check(record(definition), file + ": invalid input metadata");
    inputs[name] = { type: "string" }; // Composite input context values are strings.
    if (definition.required === true) invocationInputs[name] = "synthetic";
  }
  const outputs = {};
  for (const [name, definition] of Object.entries(action.outputs ?? {})) {
    check(record(definition) && typeof definition.value === "string",
      file + ": composite output value is required");
    outputs[name] = definition.value;
  }
  for (const [i, step] of action.runs.steps.entries()) {
    const where = file + ": runs.steps[" + i + "]";
    check(record(step), where + ": invalid step");
    const run = typeof step.run === "string";
    const uses = typeof step.uses === "string";
    check(run !== uses, where + ": exactly one of run or uses is required");
    if (run) check(typeof step.shell === "string" && step.shell.trim(), where + ": run step requires shell");
  }
  // actionlint cannot lint standalone action definitions or their internal
  // steps directly (v1.7.12). A synthetic, NEVER executed workflow invokes
  // the real action for its metadata and projects every unchanged step for
  // expression/step checks. Output expressions also get a projected job.
  const call = { uses: "./" + dirname(file) };
  if (Object.keys(invocationInputs).length) call.with = invocationInputs;
  return {
    name: "Static composite contract",
    on: { workflow_call: Object.keys(inputs).length ? { inputs } : {} },
    jobs: {
      "metadata": { "runs-on": "ubuntu-24.04", steps: [call] },
      "projected-steps": {
        "runs-on": "ubuntu-24.04",
        ...(Object.keys(outputs).length ? { outputs } : {}),
        steps: action.runs.steps,
      },
    },
  };
}

export function runLint(binary, root, args, input) {
  const result = spawnSync(binary, [...flags, ...args], {
    cwd: root, input, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  });
  return { status: result.status, output: (result.stdout ?? "") + (result.stderr ?? "") };
}

export function lintProjection(binary, root, projection) {
  // actionlint discovers the local-action metadata from the workflow's
  // actual file location. A made-up stdin filename does not reliably do so.
  // Keep the ephemeral projection OUTSIDE .github/workflows and remove it.
  const temporary = mkdtempSync(join(root, ".actionlint-projection-"));
  try {
    const file = join(temporary, "projection.yml");
    writeFileSync(file, JSON.stringify(projection, null, 2));
    return runLint(binary, root, [file]);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function lintAll(binary, root) {
  const files = trackedFiles(root);
  check(files.workflows.length > 0, "No tracked workflows were found");
  let failures = 0;
  const actual = runLint(binary, root, files.workflows);
  if (actual.status !== 0) { console.error(actual.output); failures++; }
  let composites = 0;
  let steps = 0;
  for (const file of files.actions) {
    try {
      const action = Bun.YAML.parse(readFileSync(resolve(root, file), "utf8"));
      const projected = projectComposite(file, action);
      if (!projected) continue;
      composites++;
      steps += action.runs.steps.length;
      const result = lintProjection(binary, root, projected);
      if (result.status !== 0) {
        console.error(file + ": static metadata / step projection failed\n" + result.output);
        failures++;
      }
    } catch (error) {
      console.error(file + ": " + error.message);
      failures++;
    }
  }
  console.log("Workflow files:", files.workflows.length, "composite actions:", composites,
    "composite steps projected:", steps, "failed checks:", failures);
  return failures === 0;
}

if (import.meta.main) {
  const binary = process.argv[2];
  check(binary, "Pass the verified actionlint executable path");
  process.exitCode = lintAll(resolve(binary), resolve(dirname(fileURLToPath(import.meta.url)), "../..")) ? 0 : 1;
}
