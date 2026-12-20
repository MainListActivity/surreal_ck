import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.argv[2];
if (!root) throw new Error("artifact directory required");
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
