import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

const root = process.argv[2];
if (!root) {
  console.error("claims-portal artifact guard: artifact directory argument is required");
  process.exit(1);
}
let rootStat;
try {
  rootStat = await stat(root);
} catch (error) {
  if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
    console.error(
      `claims-portal artifact guard: artifact directory does not exist (${root}). ` +
      "The test may have failed before writing summary.json/screenshots or wrote them outside the staged directory.",
    );
    process.exit(1);
  }
  console.error(`claims-portal artifact guard: failed to inspect artifact directory (${root}): ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
if (!rootStat.isDirectory()) {
  console.error(`claims-portal artifact guard: artifact path is not a directory (${root})`);
  process.exit(1);
}
const forbidden = [
  /https?:\/\//i,
  /(?:token|invite|code|state|secret|password)[=_]/i,
  /qa-[a-z0-9-]+@qa\.maplayer\.top/i,
];
const credentialValues = [process.env.QA_PORTAL_EMAIL, process.env.QA_PORTAL_PASSWORD].filter(Boolean);
const files = [];
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path);
    else files.push(path);
  }
}
await walk(root);
if (files.length === 0) {
  console.error(`claims-portal artifact guard: artifact directory is empty (${root}); expected summary.json and optional screenshots.`);
  process.exit(1);
}
for (const path of files) {
  const name = path.slice(root.length + 1);
  if (!/^summary\.json$|^claims-portal-full-\d+\.png$/i.test(name)) {
    throw new Error(`claims-portal artifact guard disallowed file: ${name}`);
  }
}
for (const path of files) {
  const bytes = await readFile(path);
  const text = bytes.toString("utf8");
  if (forbidden.some(pattern => pattern.test(text)) || credentialValues.some(value => text.includes(value))) {
    throw new Error(`claims-portal artifact guard failed: ${path}`);
  }
}
if (!files.some(path => /\.json$/i.test(path))) throw new Error("claims-portal summary missing");
console.log(`claims-portal artifact guard passed files=${files.length}`);
