/**
 * i18n 完整性门禁（随 `bun test ./src` 在 CI web-test job 运行）：
 * 1. 成对资源（X.en.ts / X.zh.ts）键集合、类型与插值占位符必须一致；
 * 2. 字符串值不得含 undefined / NaN / [object Object] 泄漏模式；
 * 3. 单语言模块与同名独立目录必须登记，防止静默扩张。
 * 同一逻辑的独立脚本版本见 web/scripts/check-i18n-parity.mjs（供本地单独执行）。
 */
import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const i18nDir = path.dirname(new URL(import.meta.url).pathname);

const SINGLE_LOCALE_ALLOWLIST: Readonly<Record<string, string>> = {
  "case-money": "仅中文格式化单位（Intl 处理英文），en 无需对应资源",
  "quota-operations": "运营侧内部文案，仅中文界面",
  "workbook-write": "工作簿写入校验与默认值，zh 为事实源；英文界面复用待决策",
  "claims-interest-errors": "利息申报错误码，en 为事实源；zh 由后端返回中文",
  "claims-portal-errors": "债权人门户错误码，en 为事实源",
  "delivery-guide": "交付向导文案，en 为事实源",
};

const INDEPENDENT_CATALOGS: Readonly<Record<string, string>> = {
  activity: "activity.en 是动作短语目录、activity.zh 是相对时间目录，同名不同物",
};

function flattenAll(obj: Record<string, unknown>, prefix = "", out = new Map<string, unknown>()) {
  for (const [key, value] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) flattenAll(value as Record<string, unknown>, p, out);
    else out.set(p, value);
  }
  return out;
}

function placeholders(text: string): string {
  return [...String(text).matchAll(/\{([a-zA-Z_]\w*)\}/gu)].map((m) => m[1]).sort().join(",");
}

const LEAK = [/\bundefined\b/u, /\bNaN\b/u, /\[object Object\]/u];

function camel(mod: string): string {
  return mod.replace(/-([a-z])/gu, (_, c) => (c as string).toUpperCase());
}

async function loadModule(file: string): Promise<Record<string, unknown>> {
  const mod = await import(pathToFileURL(path.join(i18nDir, file)).href) as Record<string, unknown>;
  const base = file.replace(/\.(en|zh)\.ts$/u, "");
  const lang = file.endsWith(".en.ts") ? "En" : "Zh";
  const preferred = mod[camel(base) + lang];
  if (preferred && typeof preferred === "object") return preferred as Record<string, unknown>;
  const candidates = Object.entries(mod).filter(([, v]) => v && typeof v === "object" && !Array.isArray(v));
  candidates.sort((a, b) => Object.keys(b[1] as object).length - Object.keys(a[1] as object).length);
  return (candidates[0]?.[1] ?? {}) as Record<string, unknown>;
}

test("双语资源键/占位符一致、单语言模块均登记", async () => {
  const files = readdirSync(i18nDir);
  const enMods = files.filter((f) => f.endsWith(".en.ts")).map((f) => f.slice(0, -6));
  const zhMods = files.filter((f) => f.endsWith(".zh.ts")).map((f) => f.slice(0, -6));
  const problems: string[] = [];

  for (const mod of enMods.filter((m) => !zhMods.includes(m))) {
    if (!SINGLE_LOCALE_ALLOWLIST[mod]) problems.push(`en-only 模块 ${mod} 未在单语言白名单登记`);
  }
  for (const mod of zhMods.filter((m) => !enMods.includes(m))) {
    if (!SINGLE_LOCALE_ALLOWLIST[mod]) problems.push(`zh-only 模块 ${mod} 未在单语言白名单登记`);
  }

  const paired = enMods.filter((m) => zhMods.includes(m) && !INDEPENDENT_CATALOGS[m]);
  for (const mod of paired) {
    const en = flattenAll(await loadModule(`${mod}.en.ts`));
    const zh = flattenAll(await loadModule(`${mod}.zh.ts`));
    for (const [key, enValue] of en) {
      if (!zh.has(key)) { problems.push(`${mod}: 键 ${key} 在 en 存在、zh 缺失`); continue; }
      const zhValue = zh.get(key);
      if (typeof enValue !== typeof zhValue) problems.push(`${mod}: 键 ${key} 类型不一致`);
      if (typeof enValue === "string" && typeof zhValue === "string") {
        for (const re of LEAK) {
          if (re.test(enValue)) problems.push(`${mod}: en ${key} 含泄漏模式 ${re.source}`);
          if (re.test(zhValue)) problems.push(`${mod}: zh ${key} 含泄漏模式 ${re.source}`);
        }
        if (placeholders(enValue) !== placeholders(zhValue)) {
          problems.push(`${mod}: 键 ${key} 占位符不一致（en={${placeholders(enValue)}} zh={${placeholders(zhValue)}}）`);
        }
      }
    }
    for (const key of zh.keys()) {
      if (!en.has(key)) problems.push(`${mod}: 键 ${key} 在 zh 存在、en 缺失`);
    }
  }

  expect(problems).toEqual([]);
});
