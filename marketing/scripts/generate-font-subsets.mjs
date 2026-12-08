// 构建前把自托管字体按营销站实际字符集二次 subset。
// fontsource 的 unicode-range 分片仍会让中文页下载大量未使用字形；这里保留同样的
// unicode-range 选择机制，但每个分片只包含站内源码出现的字符，避免运行时增加第三方字体请求。
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import subsetFont from "subset-font";

const require = createRequire(import.meta.url);
const marketingRoot = fileURLToPath(new URL("..", import.meta.url));
const outputRoot = path.join(marketingRoot, "public", "fonts");
const generatedRoot = path.join(outputRoot, "generated");
const sourceRoot = path.join(marketingRoot, "src");
const generatedSourceRoot = path.join(sourceRoot, "generated");

const FONT_PACKAGES = [
  ["@fontsource/spectral", "500.css"],
  ["@fontsource/spectral", "600.css"],
  ["@fontsource/spectral", "500-italic.css"],
  ["@fontsource-variable/plus-jakarta-sans", "index.css"],
  ["@fontsource-variable/noto-sans-sc", "index.css"],
  ["@fontsource-variable/noto-serif-sc", "index.css"],
];
const SCAN_EXTENSIONS = new Set([".astro", ".ts", ".tsx", ".js", ".mjs", ".css", ".json"]);

export function parseUnicodeRange(value) {
  return value.split(",").map((part) => {
    const token = part.trim().replace(/^U\+/iu, "");
    const wildcard = token.includes("?");
    const [rawStart, rawEnd] = token.split("-", 2);
    if (wildcard) {
      return [
        Number.parseInt(rawStart.replaceAll("?", "0"), 16),
        Number.parseInt(rawStart.replaceAll("?", "F"), 16),
      ];
    }
    const start = Number.parseInt(rawStart, 16);
    const end = rawEnd ? Number.parseInt(rawEnd, 16) : start;
    return [start, end];
  }).filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end));
}

export function unicodeRangeForText(text) {
  const codepoints = [...new Set([...text].map((char) => char.codePointAt(0)))].sort((a, b) => a - b);
  const parts = [];
  let start = null;
  let previous = null;
  const flush = () => {
    if (start === null) return;
    parts.push(start === previous
      ? `U+${start.toString(16).toUpperCase()}`
      : `U+${start.toString(16).toUpperCase()}-${previous.toString(16).toUpperCase()}`);
  };
  for (const codepoint of codepoints) {
    if (start === null || codepoint !== previous + 1) {
      flush();
      start = codepoint;
    }
    previous = codepoint;
  }
  flush();
  return parts.join(",");
}

export function textInUnicodeRanges(text, ranges) {
  let result = "";
  for (const char of text) {
    const codepoint = char.codePointAt(0);
    if (ranges.some(([start, end]) => codepoint >= start && codepoint <= end)) result += char;
  }
  return result;
}

async function scanSourceText(directory = sourceRoot) {
  let text = "";
  async function visit(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
      } else if (SCAN_EXTENSIONS.has(path.extname(entry.name))) {
        text += await readFile(full, "utf8");
      }
    }
  }
  await visit(directory);

  // 可打印 ASCII 一定保留；常见排版符号用于 HTML entity、省略号、箭头和标点。
  for (let codepoint = 0x20; codepoint <= 0x7e; codepoint += 1) text += String.fromCodePoint(codepoint);
  for (let codepoint = 0xa0; codepoint <= 0xff; codepoint += 1) text += String.fromCodePoint(codepoint);
  for (let codepoint = 0x2000; codepoint <= 0x206f; codepoint += 1) text += String.fromCodePoint(codepoint);
  for (let codepoint = 0x2190; codepoint <= 0x21ff; codepoint += 1) text += String.fromCodePoint(codepoint);
  text += "，。；：？！、（）《》【】「」『』—…·✓";
  return [...new Set(text)].join("");
}

function property(block, name) {
  return block.match(new RegExp(`${name}\\s*:\\s*([^;]+);`, "u"))?.[1]?.trim() ?? null;
}

function parseFontFaces(css, packageDirectory, cssFile) {
  return [...css.matchAll(/@font-face\s*\{([^}]+)\}/gu)].map((match) => {
    const block = match[1];
    const source = property(block, "src")?.match(/url\((['"]?)([^'")]+\.woff2)\1\)/u)?.[2];
    const unicodeRange = property(block, "unicode-range");
    if (!source || !unicodeRange) return null;
    return {
      family: property(block, "font-family")?.replaceAll("'", "") ?? "",
      style: property(block, "font-style") ?? "normal",
      weight: property(block, "font-weight") ?? "400",
      format: source.includes("variations") || property(block, "src")?.includes("woff2-variations") ? "woff2-variations" : "woff2",
      sourcePath: path.resolve(path.dirname(path.join(packageDirectory, cssFile)), source),
      sourceName: path.basename(source, ".woff2"),
      unicodeRange,
      ranges: parseUnicodeRange(unicodeRange),
    };
  }).filter(Boolean);
}

function packageDirectory(packageName) {
  return path.dirname(require.resolve(`${packageName}/package.json`));
}

function variationOptions(face) {
  if (!face.family.includes("Variable")) return {};
  return {
    variationAxes: { wght: { min: 400, max: 700 } },
  };
}

export async function generateFontSubsets() {
  const sourceText = await scanSourceText();
  const faces = [];
  for (const [packageName, cssFile] of FONT_PACKAGES) {
    const directory = packageDirectory(packageName);
    const css = await readFile(path.join(directory, cssFile), "utf8");
    faces.push(...parseFontFaces(css, directory, cssFile));
  }

  await rm(generatedRoot, { recursive: true, force: true });
  await mkdir(generatedRoot, { recursive: true });

  const cssBlocks = [];
  let inputBytes = 0;
  let outputBytes = 0;
  let outputFiles = 0;
  for (const face of faces) {
    const subsetText = textInUnicodeRanges(sourceText, face.ranges);
    if (!subsetText) continue;
    const input = await readFile(face.sourcePath);
    inputBytes += input.byteLength;
    const output = await subsetFont(input, subsetText, {
      targetFormat: "woff2",
      ...variationOptions(face),
    });
    const hash = createHash("sha256").update(output).digest("hex").slice(0, 12);
    const fileName = `${face.sourceName}.${hash}.woff2`;
    await writeFile(path.join(generatedRoot, fileName), output);
    outputBytes += output.byteLength;
    outputFiles += 1;
    const weight = face.family.includes("Variable") ? "400 700" : face.weight;
    cssBlocks.push(`@font-face{font-family:'${face.family}';font-style:${face.style};font-display:swap;font-weight:${weight};src:url(./generated/${fileName}) format('${face.format}');unicode-range:${unicodeRangeForText(subsetText)}}`);
  }

  await mkdir(outputRoot, { recursive: true });
  const cssText = `${cssBlocks.join("\n")}\n`;
  const cssHash = createHash("sha256").update(cssText).digest("hex").slice(0, 12);
  const cssFileName = `marketing-fonts.${cssHash}.css`;
  for (const entry of await readdir(outputRoot)) {
    if (/^marketing-fonts\.[0-9a-f]{12}\.css$/u.test(entry)) await rm(path.join(outputRoot, entry), { force: true });
  }
  await writeFile(path.join(outputRoot, cssFileName), cssText, "utf8");
  // 上一版的未指纹 URL 已在生产出现过；保留一个过渡副本，避免回退缓存或旧 HTML 立即 404。
  await writeFile(path.join(outputRoot, "marketing-fonts.css"), cssText, "utf8");
  await mkdir(generatedSourceRoot, { recursive: true });
  await writeFile(
    path.join(generatedSourceRoot, "font-manifest.ts"),
    `export const marketingFontCssPath = "/fonts/${cssFileName}";\n`,
    "utf8",
  );
  return { inputBytes, outputBytes, outputFiles, characters: sourceText.length, faces: faces.length, cssFileName };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await generateFontSubsets();
  console.log(`font subsets: ${result.outputFiles}/${result.faces} files, ${(result.inputBytes / 1024).toFixed(1)} KiB -> ${(result.outputBytes / 1024).toFixed(1)} KiB, ${result.characters} chars, css ${result.cssFileName}`);
}
