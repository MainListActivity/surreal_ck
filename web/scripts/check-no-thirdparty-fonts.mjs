// D59 CI 断言：构建产物 HTML/CSS/JS/SVG 中不得出现第三方字体域名。
// 运行：node scripts/check-no-thirdparty-fonts.mjs [distDir]（默认 dist）
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? "dist";
const FORBIDDEN = [/fonts\.googleapis\.com/i, /fonts\.gstatic\.com/i];
const files = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(html|css|js|svg)$/.test(name)) files.push(p);
  }
}
walk(root);
const violations = [];
for (const file of files) {
  const text = readFileSync(file, "utf8");
  for (const pattern of FORBIDDEN) {
    if (pattern.test(text)) violations.push(`${file}: ${pattern}`);
  }
}
if (violations.length > 0) {
  console.error(`third-party font references found in build output:\n${violations.join("\n")}`);
  process.exit(1);
}
console.log(`ok: ${files.length} files, no third-party font references`);
