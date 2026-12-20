// SurrealQL 数据库迁移向后兼容性 CI 门禁
//
// 背景：发布新版本时，用户浏览器里仍开着旧页面直连数据库，且数据库迁移前向执行不可回退。
// 若一次迁移直接删表/删字段/改类型/收紧校验或权限，旧页面会立刻报错；若对已有数据的
// SCHEMAFULL 表新增非空字段或改类型且未回填，生产迁移本身会在 compatibility level 4 下失败。
//
// 检查范围：默认仅检查相对 base 分支本次新增的 shared/sql/**/*.surql 迁移文件（--diff-filter=A）。
// 支持 CLI 参数：
//   node scripts/ci/check-migration-compat.mjs [base-ref]
//   node scripts/ci/check-migration-compat.mjs --base <ref>
//   node scripts/ci/check-migration-compat.mjs --files <file1> [file2 ...]
//   node scripts/ci/check-migration-compat.mjs --all [--json]
//
// 例外写法（必须同时提供非空原因和对应的前一步版本/PR，不允许空跳过标记）：
//   -- migration-compat-exception: reason=<原因说明> | prior-step=<前一步版本/PR/迁移>
// 或多行写法：
//   -- migration-compat-exception:
//   --   reason: <原因说明>
//   --   prior-step: <前一步版本/PR/迁移>

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLACEHOLDER_VALUES = new Set([
  "",
  "-",
  "none",
  "null",
  "n/a",
  "na",
  "todo",
  "tbd",
  "skip",
  "reviewed",
  "ok",
  "yes",
  "true",
]);

/**
 * Strip comments and split SurrealQL source into top-level statements separated by ';'
 * at brace/paren/bracket depth 0.
 */
export function splitSurrealStatements(source) {
  const statements = [];
  let current = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        current += "\n";
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
        current += " ";
      }
      continue;
    }

    if (inSingle) {
      current += ch;
      if (ch === "\\" && next !== undefined) {
        current += next;
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === "\\" && next !== undefined) {
        current += next;
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inBacktick) {
      current += ch;
      if (ch === String.fromCharCode(96)) {
        inBacktick = false;
      }
      continue;
    }

    if ((ch === "-" && next === "-") || (ch === "/" && next === "/")) {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === String.fromCharCode(96)) {
      inBacktick = true;
      current += ch;
      continue;
    }

    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}" && braceDepth > 0) braceDepth -= 1;

    if (ch === ";" && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = "";
      continue;
    }

    current += ch;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

export function normalizeIdentifier(raw) {
  const bt = String.fromCharCode(96);
  let s = raw.trim();
  if (s.startsWith(bt) && s.endsWith(bt)) s = s.slice(1, -1);
  return s;
}

export function normalizeWhitespace(raw) {
  return raw.replace(/\s+/g, " ").trim();
}

export function normalizeExpr(raw) {
  if (!raw) return "";
  return raw
    .replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1"')
    .replace(/\s+/g, " ")
    .replace(/\s*([(),[\]])\s*/g, "$1")
    .replace(/\bIN\b/gi, "INSIDE")
    .replace(/==/g, "=")
    .trim();
}

export function normalizeType(raw) {
  if (!raw) return "";
  return raw
    .replace(/\s+/g, " ")
    .replace(/\s*<\s*/g, "<")
    .replace(/\s*>\s*/g, ">")
    .replace(/\s*\|\s*/g, " | ")
    .replace(/\s*,\s*/g, ", ")
    .trim()
    .toLowerCase();
}

/**
 * Whether a SurrealQL TYPE accepts NONE for missing/unpopulated fields.
 */
export function typeAcceptsNone(rawType) {
  if (!rawType) return true;
  const t = normalizeType(rawType);
  if (t === "any" || t === "none") return true;
  if (/^option<.*>$/.test(t)) return true;
  const parts = splitTopLevel(t, "|").map((p) => p.trim());
  return parts.some((p) => p === "none" || p === "any" || /^option<.*>$/.test(p));
}

/**
 * Whether newType is guaranteed to accept every value accepted by oldType.
 */
export function isTypeSuperset(oldRaw, newRaw) {
  const oldT = normalizeType(oldRaw);
  const newT = normalizeType(newRaw);
  if (!oldT || !newT) return true;
  if (oldT === newT) return true;
  if (newT === "any") return true;
  if (newT === "option<" + oldT + ">") return true;
  const oldOpt = /^option<(.+)>$/.exec(oldT);
  const newOpt = /^option<(.+)>$/.exec(newT);
  if (oldOpt && newOpt) {
    return isTypeSuperset(oldOpt[1], newOpt[1]);
  }
  if (!oldOpt && newOpt) {
    return isTypeSuperset(oldT, newOpt[1]);
  }
  if (oldT === "int" && (newT === "number" || newT === "float" || newT === "option<number>" || newT === "option<float>")) {
    return true;
  }
  const newParts = splitTopLevel(newT, "|").map((p) => p.trim());
  const oldParts = splitTopLevel(oldT, "|").map((p) => p.trim());
  if (newParts.length > 1 && oldParts.every((p) => newParts.includes(p))) {
    return true;
  }
  return false;
}

function splitTopLevel(text, sepChar) {
  const parts = [];
  let cur = "";
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inSingle) {
      cur += ch;
      if (ch === "\\" && i + 1 < text.length) {
        cur += text[++i];
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === "\\" && i + 1 < text.length) {
        cur += text[++i];
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") { inSingle = true; cur += ch; continue; }
    if (ch === '"') { inDouble = true; cur += ch; continue; }
    if (ch === "<") angle += 1;
    else if (ch === ">" && angle > 0) angle -= 1;
    else if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}" && brace > 0) brace -= 1;

    if (ch === sepChar && angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

/**
 * Scan top-level keyword boundaries (outside strings, parens, brackets, braces, angle brackets).
 */
function findTopLevelClausePositions(text, keywords) {
  const positions = [];
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  const bt = String.fromCharCode(96);

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "\\" && i + 1 < text.length) i += 1;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < text.length) i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === bt) inBacktick = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === bt) { inBacktick = true; continue; }
    if (ch === "(") { paren += 1; continue; }
    if (ch === ")" && paren > 0) { paren -= 1; continue; }
    if (ch === "[") { bracket += 1; continue; }
    if (ch === "]" && bracket > 0) { bracket -= 1; continue; }
    if (ch === "{") { brace += 1; continue; }
    if (ch === "}" && brace > 0) { brace -= 1; continue; }
    if (ch === "<" && text[i + 1] !== "=" && text[i - 1] !== " ") {
      angle += 1;
      continue;
    }
    if (ch === ">" && angle > 0 && text[i + 1] !== "=" && text[i - 1] !== "-") {
      angle -= 1;
      continue;
    }

    if (paren !== 0 || bracket !== 0 || brace !== 0 || angle !== 0) continue;

    const prev = i === 0 ? " " : text[i - 1];
    if (/[A-Za-z0-9_:$]/.test(prev)) continue;

    for (const kw of keywords) {
      const slice = text.slice(i, i + kw.length);
      if (slice.toUpperCase() === kw) {
        const after = text[i + kw.length] ?? " ";
        if (!/[A-Za-z0-9_:]/.test(after)) {
          positions.push({ keyword: kw, start: i, end: i + kw.length });
          i += kw.length - 1;
          break;
        }
      }
    }
  }
  return positions;
}

export function parsePermissionsClause(permText) {
  const trimmed = normalizeWhitespace(permText);
  if (!trimmed) return null;
  if (/^NONE$/i.test(trimmed)) {
    return { select: "NONE", create: "NONE", update: "NONE", delete: "NONE" };
  }
  if (/^FULL$/i.test(trimmed)) {
    return { select: "FULL", create: "FULL", update: "FULL", delete: "FULL" };
  }

  const result = {};
  const forPositions = findTopLevelClausePositions(trimmed, ["FOR"]);
  for (let idx = 0; idx < forPositions.length; idx += 1) {
    const start = forPositions[idx].end;
    const end = idx + 1 < forPositions.length ? forPositions[idx + 1].start : trimmed.length;
    const segment = trimmed.slice(start, end).trim();
    const match = /^(select|create|update|delete(?:\s*,\s*(?:select|create|update|delete))*)\s+([\s\S]+)$/i.exec(segment);
    if (!match) continue;
    const ops = match[1].split(",").map((op) => op.trim().toLowerCase());
    const body = match[2].trim();
    let normalized;
    if (/^FULL$/i.test(body)) normalized = "FULL";
    else if (/^NONE$/i.test(body)) normalized = "NONE";
    else normalized = "WHERE " + normalizeExpr(body.replace(/^WHERE\s+/i, ""));
    for (const op of ops) {
      result[op] = normalized;
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

const IDENT_RE_SRC = "(?:\\x60[^\\x60]+\\x60|[\\w.*:-]+)";

export function parseStatement(stmt) {
  const clean = stmt.trim();
  if (!clean) return null;

  // 1. REMOVE TABLE|FIELD|INDEX|FUNCTION|EVENT|ACCESS
  const removeRe = new RegExp(
    "^REMOVE\\s+(TABLE|FIELD|INDEX|FUNCTION|EVENT|ACCESS)\\s+(?:IF\\s+EXISTS\\s+)?(fn::[\\w:]+|" +
      IDENT_RE_SRC +
      ")(?:\\s+ON\\s+(?:TABLE\\s+)?(" +
      IDENT_RE_SRC +
      "))?",
    "i",
  );
  const removeMatch = removeRe.exec(clean);
  if (removeMatch) {
    return {
      kind: "REMOVE",
      objectKind: removeMatch[1].toUpperCase(),
      name: normalizeIdentifier(removeMatch[2]),
      table: removeMatch[3] ? normalizeIdentifier(removeMatch[3]) : null,
      raw: clean,
    };
  }

  // 2. DEFINE TABLE / ALTER TABLE
  const defineTableRe = new RegExp(
    "^DEFINE\\s+TABLE\\s+(?:(IF\\s+NOT\\s+EXISTS|OVERWRITE)\\s+)?(" + IDENT_RE_SRC + ")([\\s\\S]*)$",
    "i",
  );
  const defineTableMatch = defineTableRe.exec(clean);
  if (defineTableMatch) {
    const modifier = defineTableMatch[1] ? normalizeWhitespace(defineTableMatch[1]).toUpperCase() : "NONE";
    const table = normalizeIdentifier(defineTableMatch[2]);
    const rest = defineTableMatch[3] ?? "";
    const schemaMode = /\bSCHEMAFULL\b/i.test(rest)
      ? "SCHEMAFULL"
      : /\bSCHEMALESS\b/i.test(rest)
        ? "SCHEMALESS"
        : null;
    const clauses = findTopLevelClausePositions(rest, ["PERMISSIONS", "COMMENT", "CHANGEFEED"]);
    const permClause = clauses.find((c) => c.keyword === "PERMISSIONS");
    let permissions = null;
    if (permClause) {
      const nextClause = clauses.find((c) => c.start > permClause.start);
      const permBody = rest.slice(permClause.end, nextClause ? nextClause.start : rest.length);
      permissions = parsePermissionsClause(permBody);
    }
    return {
      kind: "DEFINE_TABLE",
      modifier,
      table,
      schemaMode,
      permissions,
      raw: clean,
    };
  }

  const alterTableRe = new RegExp(
    "^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(" + IDENT_RE_SRC + ")([\\s\\S]*)$",
    "i",
  );
  const alterTableMatch = alterTableRe.exec(clean);
  if (alterTableMatch) {
    const table = normalizeIdentifier(alterTableMatch[1]);
    const rest = alterTableMatch[2] ?? "";
    const schemaMode = /\bSCHEMAFULL\b/i.test(rest)
      ? "SCHEMAFULL"
      : /\bSCHEMALESS\b/i.test(rest)
        ? "SCHEMALESS"
        : null;
    const clauses = findTopLevelClausePositions(rest, ["PERMISSIONS", "COMMENT", "CHANGEFEED"]);
    const permClause = clauses.find((c) => c.keyword === "PERMISSIONS");
    let permissions = null;
    if (permClause) {
      const nextClause = clauses.find((c) => c.start > permClause.start);
      const permBody = rest.slice(permClause.end, nextClause ? nextClause.start : rest.length);
      permissions = parsePermissionsClause(permBody);
    }
    return {
      kind: "ALTER_TABLE",
      table,
      schemaMode,
      permissions,
      raw: clean,
    };
  }

  // 3. DEFINE FIELD / ALTER FIELD
  const defineFieldRe = new RegExp(
    "^DEFINE\\s+FIELD\\s+(?:(IF\\s+NOT\\s+EXISTS|OVERWRITE)\\s+)?(" +
      IDENT_RE_SRC +
      ")\\s+ON\\s+(?:TABLE\\s+)?(" +
      IDENT_RE_SRC +
      ")([\\s\\S]*)$",
    "i",
  );
  const defineFieldMatch = defineFieldRe.exec(clean);
  if (defineFieldMatch) {
    const modifier = defineFieldMatch[1] ? normalizeWhitespace(defineFieldMatch[1]).toUpperCase() : "NONE";
    const field = normalizeIdentifier(defineFieldMatch[2]);
    const table = normalizeIdentifier(defineFieldMatch[3]);
    const rest = defineFieldMatch[4] ?? "";
    return {
      kind: "DEFINE_FIELD",
      modifier,
      field,
      table,
      ...parseFieldClauses(rest),
      raw: clean,
    };
  }

  const alterFieldRe = new RegExp(
    "^ALTER\\s+FIELD\\s+(?:IF\\s+EXISTS\\s+)?(" +
      IDENT_RE_SRC +
      ")\\s+ON\\s+(?:TABLE\\s+)?(" +
      IDENT_RE_SRC +
      ")([\\s\\S]*)$",
    "i",
  );
  const alterFieldMatch = alterFieldRe.exec(clean);
  if (alterFieldMatch) {
    const field = normalizeIdentifier(alterFieldMatch[1]);
    const table = normalizeIdentifier(alterFieldMatch[2]);
    const rest = alterFieldMatch[3] ?? "";
    return {
      kind: "ALTER_FIELD",
      field,
      table,
      ...parseFieldClauses(rest),
      raw: clean,
    };
  }

  // 4. DEFINE FUNCTION
  const defineFnMatch = /^DEFINE\s+FUNCTION\s+(?:(IF\s+NOT\s+EXISTS|OVERWRITE)\s+)?(fn::[\w:]+)\s*\(([\s\S]*?)\)\s*(?:->\s*([^{]+?))?\s*\{/i.exec(clean);
  if (defineFnMatch) {
    const modifier = defineFnMatch[1] ? normalizeWhitespace(defineFnMatch[1]).toUpperCase() : "NONE";
    const name = defineFnMatch[2].toLowerCase();
    const rawParams = defineFnMatch[3].trim();
    const params = [];
    if (rawParams) {
      for (const piece of splitTopLevel(rawParams, ",")) {
        const p = piece.trim();
        if (!p) continue;
        const colonIdx = p.indexOf(":");
        if (colonIdx === -1) {
          params.push({ name: p, type: "any" });
        } else {
          params.push({
            name: p.slice(0, colonIdx).trim(),
            type: normalizeType(p.slice(colonIdx + 1)),
          });
        }
      }
    }
    return {
      kind: "DEFINE_FUNCTION",
      modifier,
      name,
      params,
      raw: clean,
    };
  }

  return null;
}

function parseFieldClauses(rest) {
  const clauseNames = [
    "FLEXIBLE",
    "TYPE",
    "DEFAULT ALWAYS",
    "DEFAULT",
    "VALUE",
    "ASSERT",
    "PERMISSIONS",
    "READONLY",
    "COMMENT",
    "REFERENCE",
    "MIGRATE EXISTING ROWS",
  ];
  const positions = findTopLevelClausePositions(rest, clauseNames);
  let type = null;
  let hasDefault = false;
  let hasValue = false;
  let assertExpr = null;
  let permissions = null;
  let hasMigrateExistingRows = false;
  let flexible = false;

  for (let i = 0; i < positions.length; i += 1) {
    const cur = positions[i];
    const nextStart = i + 1 < positions.length ? positions[i + 1].start : rest.length;
    const body = rest.slice(cur.end, nextStart).trim();

    if (cur.keyword === "FLEXIBLE") {
      flexible = true;
    } else if (cur.keyword === "TYPE") {
      type = normalizeType(body);
    } else if (cur.keyword === "DEFAULT" || cur.keyword === "DEFAULT ALWAYS") {
      hasDefault = true;
    } else if (cur.keyword === "VALUE") {
      hasValue = true;
    } else if (cur.keyword === "ASSERT") {
      assertExpr = body;
    } else if (cur.keyword === "PERMISSIONS") {
      permissions = parsePermissionsClause(body);
    } else if (cur.keyword === "MIGRATE EXISTING ROWS") {
      hasMigrateExistingRows = true;
    }
  }

  return { type, hasDefault, hasValue, assertExpr, permissions, hasMigrateExistingRows, flexible };
}

function parseEnumAssert(expr) {
  if (!expr) return null;
  const norm = normalizeExpr(expr);
  let allowsNone = false;
  let body = norm;
  const nonePrefix = /^\$value\s*=\s*NONE\s+OR\s+([\s\S]+)$/i.exec(body);
  if (nonePrefix) {
    allowsNone = true;
    body = nonePrefix[1].trim();
  }
  const insideMatch = /^\$value\s+INSIDE\s*\[([\s\S]*)\]$/i.exec(body);
  if (!insideMatch) return null;
  const items = splitTopLevel(insideMatch[1], ",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { allowsNone, items: new Set(items) };
}

function parseLengthRangeAssert(expr) {
  if (!expr) return null;
  const norm = normalizeExpr(expr);
  let allowsNone = false;
  let body = norm;
  const nonePrefix = /^\$value\s*=\s*NONE\s+OR\s+([\s\S]+)$/i.exec(body);
  if (nonePrefix) {
    allowsNone = true;
    body = nonePrefix[1].trim();
  }
  const leMatch = /^string::len\(([^)]+)\)\s*<=\s*(\d+)$/i.exec(body);
  if (leMatch) {
    return { allowsNone, target: leMatch[1].trim(), min: 0, max: Number(leMatch[2]) };
  }
  const rangeMatch = /^string::len\(([^)]+)\)\s+INSIDE\s+(\d+)\.\.=(\d+)$/i.exec(body);
  if (rangeMatch) {
    return { allowsNone, target: rangeMatch[1].trim(), min: Number(rangeMatch[2]), max: Number(rangeMatch[3]) };
  }
  return null;
}

export function isAssertSafeChange(oldAssert, newAssert) {
  if (!newAssert || /^NONE$/i.test(newAssert.trim())) return true;
  if (!oldAssert) return false;

  const oldNorm = normalizeExpr(oldAssert);
  const newNorm = normalizeExpr(newAssert);
  if (oldNorm === newNorm) return true;

  const oldEnum = parseEnumAssert(oldAssert);
  const newEnum = parseEnumAssert(newAssert);
  if (oldEnum && newEnum) {
    if (oldEnum.allowsNone && !newEnum.allowsNone) return false;
    for (const item of oldEnum.items) {
      if (!newEnum.items.has(item)) return false;
    }
    return true;
  }

  const oldRange = parseLengthRangeAssert(oldAssert);
  const newRange = parseLengthRangeAssert(newAssert);
  if (oldRange && newRange && oldRange.target === newRange.target) {
    if (oldRange.allowsNone && !newRange.allowsNone) return false;
    if (newRange.min <= oldRange.min && newRange.max >= oldRange.max) return true;
    return false;
  }

  if (
    newNorm.startsWith(oldNorm + " OR ") ||
    newNorm.startsWith("(" + oldNorm + ") OR ") ||
    newNorm.endsWith(" OR " + oldNorm) ||
    newNorm.endsWith(" OR (" + oldNorm + ")")
  ) {
    return true;
  }

  return false;
}

export function isPermissionOpSafeChange(oldPerm, newPerm) {
  if (!newPerm) return true;
  const oldNorm = oldPerm ?? "NONE";
  if (oldNorm === newPerm) return true;
  if (newPerm === "FULL") return true;
  if (oldNorm === "NONE") return true;
  if (newPerm === "NONE") return false;
  if (oldNorm === "FULL" && newPerm !== "FULL") return false;

  const oldExpr = oldNorm.replace(/^WHERE\s+/i, "");
  const newExpr = newPerm.replace(/^WHERE\s+/i, "");
  if (oldExpr === newExpr) return true;

  if (
    newExpr.startsWith(oldExpr + " OR ") ||
    newExpr.startsWith("(" + oldExpr + ") OR ") ||
    newExpr.endsWith(" OR " + oldExpr) ||
    newExpr.endsWith(" OR (" + oldExpr + ")")
  ) {
    return true;
  }

  if (
    oldExpr.startsWith(newExpr + " AND ") ||
    oldExpr.startsWith("(" + newExpr + ") AND ") ||
    oldExpr.endsWith(" AND " + newExpr) ||
    oldExpr.endsWith(" AND (" + newExpr + ")")
  ) {
    return true;
  }

  const inRe = /^\$auth\s+INSIDE\s+\[([^\]]+)\]$/i;
  const oldIn = inRe.exec(oldExpr);
  const newIn = inRe.exec(newExpr);
  if (oldIn && newIn) {
    const oldSet = new Set(splitTopLevel(oldIn[1], ",").map((s) => s.trim()));
    const newSet = new Set(splitTopLevel(newIn[1], ",").map((s) => s.trim()));
    if ([...oldSet].every((x) => newSet.has(x))) return true;
  }
  const eqRe = /^\$auth\s*=\s*([^\s]+)$/i;
  const oldEq = eqRe.exec(oldExpr);
  if (oldEq && newIn) {
    const newSet = new Set(splitTopLevel(newIn[1], ",").map((s) => s.trim()));
    if (newSet.has(oldEq[1].trim())) return true;
  }

  return false;
}

export function createSchemaState() {
  return {
    tables: new Map(),
    functions: new Map(),
  };
}

export function applyStatementToState(state, parsed) {
  if (!parsed) return;

  if (parsed.kind === "DEFINE_TABLE") {
    const existing = state.tables.get(parsed.table);
    if (!existing) {
      state.tables.set(parsed.table, {
        schemaMode: parsed.schemaMode ?? "SCHEMALESS",
        permissions: parsed.permissions ?? { select: "NONE", create: "NONE", update: "NONE", delete: "NONE" },
        fields: new Map(),
      });
    } else if (parsed.modifier !== "IF NOT EXISTS") {
      if (parsed.schemaMode) existing.schemaMode = parsed.schemaMode;
      if (parsed.permissions) existing.permissions = { ...existing.permissions, ...parsed.permissions };
    }
    return;
  }

  if (parsed.kind === "ALTER_TABLE") {
    let existing = state.tables.get(parsed.table);
    if (!existing) {
      existing = {
        schemaMode: parsed.schemaMode ?? "SCHEMAFULL",
        permissions: { select: "NONE", create: "NONE", update: "NONE", delete: "NONE" },
        fields: new Map(),
      };
      state.tables.set(parsed.table, existing);
    }
    if (parsed.schemaMode) existing.schemaMode = parsed.schemaMode;
    if (parsed.permissions) existing.permissions = { ...existing.permissions, ...parsed.permissions };
    return;
  }

  if (parsed.kind === "DEFINE_FIELD") {
    let tbl = state.tables.get(parsed.table);
    if (!tbl) {
      tbl = {
        schemaMode: "SCHEMAFULL",
        permissions: { select: "NONE", create: "NONE", update: "NONE", delete: "NONE" },
        fields: new Map(),
      };
      state.tables.set(parsed.table, tbl);
    }
    const existing = tbl.fields.get(parsed.field);
    if (!existing || parsed.modifier !== "IF NOT EXISTS") {
      tbl.fields.set(parsed.field, {
        type: parsed.type ?? existing?.type ?? null,
        assertExpr: parsed.modifier === "OVERWRITE" ? parsed.assertExpr : (parsed.assertExpr ?? existing?.assertExpr ?? null),
        hasDefault: parsed.hasDefault || (parsed.modifier !== "OVERWRITE" && Boolean(existing?.hasDefault)),
        hasValue: parsed.hasValue || (parsed.modifier !== "OVERWRITE" && Boolean(existing?.hasValue)),
      });
    }
    return;
  }

  if (parsed.kind === "ALTER_FIELD") {
    const tbl = state.tables.get(parsed.table);
    if (!tbl) return;
    const existing = tbl.fields.get(parsed.field);
    if (!existing) return;
    if (parsed.type) existing.type = parsed.type;
    if (parsed.assertExpr !== null) existing.assertExpr = parsed.assertExpr;
    if (parsed.hasDefault) existing.hasDefault = true;
    if (parsed.hasValue) existing.hasValue = true;
    return;
  }

  if (parsed.kind === "DEFINE_FUNCTION") {
    if (!state.functions.has(parsed.name) || parsed.modifier !== "IF NOT EXISTS") {
      state.functions.set(parsed.name, { params: parsed.params });
    }
    return;
  }

  if (parsed.kind === "REMOVE") {
    if (parsed.objectKind === "TABLE") {
      state.tables.delete(parsed.name);
    } else if (parsed.objectKind === "FIELD" && parsed.table) {
      state.tables.get(parsed.table)?.fields.delete(parsed.name);
    } else if (parsed.objectKind === "FUNCTION") {
      state.functions.delete(parsed.name.toLowerCase());
    }
  }
}

export function buildSchemaStateFromSources(sources) {
  const state = createSchemaState();
  for (const src of sources) {
    for (const stmt of splitSurrealStatements(src)) {
      applyStatementToState(state, parseStatement(stmt));
    }
  }
  return state;
}

export function parseExceptionHeader(source) {
  const commentLines = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("--"))
    .map((line) => line.replace(/^--\s?/, "").trim());

  const legacySkip = commentLines.find((line) =>
    /^(rollback-impact|skip-migration-compat|migration-compat-skip|compat-skip)\b/i.test(line),
  );
  const excIdx = commentLines.findIndex((line) => /^migration-compat-exception\b/i.test(line));

  if (excIdx === -1) {
    if (legacySkip) {
      return {
        status: "invalid",
        error:
          '检测到不支持的跳过标记（"' +
          legacySkip.slice(0, 80) +
          '"）；例外必须使用 "-- migration-compat-exception: reason=<原因> | prior-step=<前一步版本/PR>" 并同时写明原因与前一步版本。',
      };
    }
    return { status: "none" };
  }

  const headerLine = commentLines[excIdx];
  const inlineBody = headerLine.replace(/^migration-compat-exception\s*:?\s*/i, "").trim();

  let reason = "";
  let priorStep = "";

  const extractFromText = (text) => {
    const reasonMatch = /(?:^|[|;])\s*reason\s*[:=]\s*([^|;]+)/i.exec(text);
    if (reasonMatch) reason = reasonMatch[1].trim();
    const priorMatch = /(?:^|[|;])\s*prior[-_ ]?step\s*[:=]\s*([^|;]+)/i.exec(text);
    if (priorMatch) priorStep = priorMatch[1].trim();
  };

  if (inlineBody) extractFromText(inlineBody);

  for (let i = excIdx + 1; i < Math.min(commentLines.length, excIdx + 6); i += 1) {
    const line = commentLines[i];
    if (/^reason\s*[:=]/i.test(line) || /^prior[-_ ]?step\s*[:=]/i.test(line)) {
      extractFromText(line);
    } else if (line === "" || /^[A-Z]+\s+/.test(line)) {
      break;
    }
  }

  const reasonLow = reason.toLowerCase();
  const priorLow = priorStep.toLowerCase();

  if (!reason || PLACEHOLDER_VALUES.has(reasonLow) || reason.length < 4) {
    return {
      status: "invalid",
      error:
        "例外标记缺少有效原因（reason）；不能只写空的跳过标记，请按 '-- migration-compat-exception: reason=<具体原因> | prior-step=<前一步版本/PR>' 写明原因和前一步版本。",
    };
  }
  if (!priorStep || PLACEHOLDER_VALUES.has(priorLow) || priorStep.length < 2) {
    return {
      status: "invalid",
      error:
        "例外标记缺少对应的前一步版本（prior-step）；不能只写空的跳过标记，请按 '-- migration-compat-exception: reason=<具体原因> | prior-step=<前一步版本/PR>' 写明前一步版本/PR。",
    };
  }

  return { status: "valid", reason, priorStep };
}

export function analyzeMigrationContent(filePath, content, priorState) {
  const findings = [];
  const exception = parseExceptionHeader(content);
  const statements = splitSurrealStatements(content);

  const tablesCreatedHere = new Set();
  const workingState = createSchemaState();
  for (const [tName, tVal] of priorState.tables.entries()) {
    workingState.tables.set(tName, {
      schemaMode: tVal.schemaMode,
      permissions: { ...tVal.permissions },
      fields: new Map([...tVal.fields.entries()].map(([k, v]) => [k, { ...v }])),
    });
  }
  for (const [fName, fVal] of priorState.functions.entries()) {
    workingState.functions.set(fName, { params: [...fVal.params] });
  }

  for (const stmt of statements) {
    const parsed = parseStatement(stmt);
    if (!parsed) continue;

    // Rule 1a: REMOVE TABLE / FIELD / INDEX / FUNCTION / EVENT / ACCESS
    if (parsed.kind === "REMOVE") {
      const target = parsed.table ? parsed.table + "." + parsed.name : parsed.name;
      findings.push({
        file: filePath,
        rule: "REMOVE-OBJECT",
        target: parsed.objectKind + " " + target,
        message:
          "禁止直接删除已有 " +
          parsed.objectKind +
          "（" +
          target +
          "），仍在运行的旧页面或旧服务会立刻报错；请先发布不再依赖该对象的新版本，待旧页面全部更新后再在后续迁移中删除并写明例外原因与前一步版本。",
      });
      applyStatementToState(workingState, parsed);
      continue;
    }

    // Rule 1c-2: DEFINE TABLE / ALTER TABLE permissions tightening
    if (parsed.kind === "DEFINE_TABLE") {
      const existedPrior = priorState.tables.has(parsed.table);
      if (!existedPrior) {
        tablesCreatedHere.add(parsed.table);
      } else if (parsed.modifier !== "IF NOT EXISTS" && parsed.permissions) {
        const oldPerms = workingState.tables.get(parsed.table)?.permissions ?? {};
        const tightenedOps = [];
        for (const op of ["select", "create", "update", "delete"]) {
          if (parsed.permissions[op] !== undefined && !isPermissionOpSafeChange(oldPerms[op], parsed.permissions[op])) {
            tightenedOps.push(op + ": " + (oldPerms[op] ?? "NONE") + " -> " + parsed.permissions[op]);
          }
        }
        if (tightenedOps.length > 0) {
          findings.push({
            file: filePath,
            rule: "PERMISSIONS-TIGHTENED",
            target: parsed.table,
            message:
              "收紧已有表 " +
              parsed.table +
              " 的读写权限（" +
              tightenedOps.join("；") +
              "）会让仍在运行的旧页面请求被拒绝；请先发布适配新权限的版本并待旧页面更新完毕，再在后续迁移中收紧权限并写明例外。",
          });
        }
      }
      applyStatementToState(workingState, parsed);
      continue;
    }

    if (parsed.kind === "ALTER_TABLE") {
      const existedPrior = priorState.tables.has(parsed.table);
      if (existedPrior && parsed.permissions) {
        const oldPerms = workingState.tables.get(parsed.table)?.permissions ?? {};
        const tightenedOps = [];
        for (const op of ["select", "create", "update", "delete"]) {
          if (parsed.permissions[op] !== undefined && !isPermissionOpSafeChange(oldPerms[op], parsed.permissions[op])) {
            tightenedOps.push(op + ": " + (oldPerms[op] ?? "NONE") + " -> " + parsed.permissions[op]);
          }
        }
        if (tightenedOps.length > 0) {
          findings.push({
            file: filePath,
            rule: "PERMISSIONS-TIGHTENED",
            target: parsed.table,
            message:
              "收紧已有表 " +
              parsed.table +
              " 的读写权限（" +
              tightenedOps.join("；") +
              "）会让仍在运行的旧页面请求被拒绝；请先发布适配新权限的版本并待旧页面更新完毕，再在后续迁移中收紧权限并写明例外。",
          });
        }
      }
      applyStatementToState(workingState, parsed);
      continue;
    }

    // Rule 1b, 1c-1, and Rule 2 on DEFINE FIELD / ALTER FIELD
    if (parsed.kind === "DEFINE_FIELD" || parsed.kind === "ALTER_FIELD") {
      const isNewTable = tablesCreatedHere.has(parsed.table);
      const existedTablePrior = priorState.tables.has(parsed.table);
      const tblState = workingState.tables.get(parsed.table);
      const priorField = priorState.tables.get(parsed.table)?.fields.get(parsed.field);
      const currentField = tblState?.fields.get(parsed.field);
      const isNestedField = parsed.field.includes(".");

      if (!isNewTable && existedTablePrior) {
        if (priorField) {
          const effectiveUpdate = parsed.kind === "ALTER_FIELD" || parsed.modifier !== "IF NOT EXISTS";
          if (effectiveUpdate) {
            // Rule 1b-1: Modifying TYPE of an existing field
            if (parsed.type && currentField?.type && normalizeType(parsed.type) !== normalizeType(currentField.type)) {
              findings.push({
                file: filePath,
                rule: "FIELD-TYPE-CHANGED",
                target: parsed.table + "." + parsed.field,
                message:
                  "修改已有字段 " +
                  parsed.table +
                  "." +
                  parsed.field +
                  " 的类型（" +
                  currentField.type +
                  " -> " +
                  parsed.type +
                  "）会导致旧页面按旧类型读写报错；请先新增新字段并双写过渡，待旧页面全部更新后再切换并清理旧字段。",
              });

              // Rule 2: Existing-data incompatibility
              if (!isTypeSuperset(currentField.type, parsed.type) && !parsed.hasMigrateExistingRows) {
                findings.push({
                  file: filePath,
                  rule: "EXISTING-DATA-INCOMPATIBLE",
                  target: parsed.table + "." + parsed.field,
                  message:
                    "修改已有表 " +
                    parsed.table +
                    " 字段 " +
                    parsed.field +
                    " 的类型（" +
                    currentField.type +
                    " -> " +
                    parsed.type +
                    "）未包含 MIGRATE EXISTING ROWS，旧数据不符合新类型会导致生产迁移失败；请先使用兼容旧数据的类型或补充 MIGRATE EXISTING ROWS 回填旧行。",
                });
              }
            }

            // Rule 1c-1: Tightening ASSERT on an existing field
            if (parsed.assertExpr !== null && !isAssertSafeChange(currentField?.assertExpr ?? null, parsed.assertExpr)) {
              findings.push({
                file: filePath,
                rule: "ASSERT-TIGHTENED",
                target: parsed.table + "." + parsed.field,
                message:
                  "给已有字段 " +
                  parsed.table +
                  "." +
                  parsed.field +
                  " 收紧校验条件（ASSERT）会导致旧页面写入或既有数据触发校验失败；请先让新版前端按新约束写入并清洗历史数据，待旧页面更新后再在后续迁移中收紧并写明例外。",
              });
            }
          }
        } else if (parsed.kind === "DEFINE_FIELD" && !isNestedField) {
          const nonOptional = parsed.type && !typeAcceptsNone(parsed.type);
          if (nonOptional) {
            // Rule 1b-2: Required field without DEFAULT/VALUE on existing table
            if (!parsed.hasDefault && !parsed.hasValue) {
              findings.push({
                file: filePath,
                rule: "REQUIRED-FIELD-NO-DEFAULT",
                target: parsed.table + "." + parsed.field,
                message:
                  "给已有表 " +
                  parsed.table +
                  " 新增无默认值的必填字段 " +
                  parsed.field +
                  "（TYPE " +
                  parsed.type +
                  "）会导致旧页面写入记录因缺字段报错；请先改为 option<" +
                  parsed.type +
                  ">，或提供 DEFAULT 并配合 MIGRATE EXISTING ROWS 回填既有行。",
              });
            }

            // Rule 2: Existing-data incompatibility on SCHEMAFULL existing table without MIGRATE EXISTING ROWS
            const isSchemafull = (tblState?.schemaMode ?? "SCHEMAFULL") === "SCHEMAFULL";
            if (isSchemafull && !parsed.hasMigrateExistingRows) {
              findings.push({
                file: filePath,
                rule: "EXISTING-DATA-INCOMPATIBLE",
                target: parsed.table + "." + parsed.field,
                message:
                  "给已有数据的 SCHEMAFULL 表 " +
                  parsed.table +
                  " 新增非空字段 " +
                  parsed.field +
                  "（TYPE " +
                  parsed.type +
                  "）且未写 MIGRATE EXISTING ROWS，DEFAULT 不会回填旧行，在 compatibility level 4 生产库上会直接迁移失败；请先改为 option<" +
                  parsed.type +
                  ">，或补写 MIGRATE EXISTING ROWS AS <名称> USING <默认值>。",
              });
            }
          }
        }
      }

      applyStatementToState(workingState, parsed);
      continue;
    }

    // Rule 1d: Modifying parameters of an existing custom function
    if (parsed.kind === "DEFINE_FUNCTION") {
      const priorFn = priorState.functions.get(parsed.name);
      if (priorFn && parsed.modifier !== "IF NOT EXISTS") {
        const oldSig = priorFn.params.map((p) => p.type).join(", ");
        const newSig = parsed.params.map((p) => p.type).join(", ");
        if (oldSig !== newSig) {
          findings.push({
            file: filePath,
            rule: "FUNCTION-PARAMS-CHANGED",
            target: parsed.name,
            message:
              "修改已有自定义函数 " +
              parsed.name +
              " 的参数签名（(" +
              oldSig +
              ") -> (" +
              newSig +
              ")）会导致旧页面或旧事件按原参数调用报错；请先新增带新签名的新函数（如 " +
              parsed.name +
              "_v2），待所有旧调用切换后再清理旧函数。",
          });
        }
      }
      applyStatementToState(workingState, parsed);
      continue;
    }
  }

  return { file: filePath, findings, exception };
}

function listAllSurqlFiles(rootDir) {
  const out = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".surql")) out.push(full);
    }
  };
  if (existsSync(rootDir)) walk(rootDir);
  return out.sort();
}

export function checkMigrationFiles(targetFiles, repoRoot = process.cwd()) {
  const sqlRoot = path.join(repoRoot, "shared/sql");
  const allFiles = listAllSurqlFiles(sqlRoot).map((f) => path.relative(repoRoot, f).split(path.sep).join("/"));

  const byDir = new Map();
  for (const rel of allFiles) {
    const dir = path.posix.dirname(rel);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(rel);
  }
  for (const list of byDir.values()) list.sort();

  const normalizedTargets = targetFiles.map((f) => {
    const rel = path.isAbsolute(f) ? path.relative(repoRoot, f) : f;
    return rel.split(path.sep).join("/");
  });

  const results = [];
  for (const rel of normalizedTargets) {
    const dir = path.posix.dirname(rel);
    const siblings = byDir.get(dir) ?? [];
    const priorFiles = siblings.filter((s) => s < rel);
    const priorSources = priorFiles.map((s) => readFileSync(path.join(repoRoot, s), "utf8"));
    const priorState = buildSchemaStateFromSources(priorSources);
    const content = readFileSync(path.join(repoRoot, rel), "utf8");
    results.push(analyzeMigrationContent(rel, content, priorState));
  }
  return results;
}

function getAddedSqlFilesFromGit(baseRef) {
  let mergeBase;
  try {
    mergeBase = execFileSync("git", ["merge-base", baseRef, "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return { skipped: true, reason: "无法解析 base " + baseRef + "，跳过（非 PR 环境）", files: [] };
  }
  const diff = execFileSync(
    "git",
    ["diff", "--diff-filter=A", "--name-only", mergeBase, "HEAD", "--", "shared/sql/"],
    { encoding: "utf8" },
  ).trim();
  const files = diff
    ? diff
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.endsWith(".surql") && existsSync(s))
    : [];
  return { skipped: false, files };
}

function main() {
  const args = process.argv.slice(2);
  let mode = "git";
  let baseRef = "origin/main";
  const explicitFiles = [];
  let jsonOut = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--all") {
      mode = "all";
    } else if (a === "--json") {
      jsonOut = true;
    } else if (a === "--base" && args[i + 1]) {
      mode = "git";
      baseRef = args[++i];
    } else if (a === "--files") {
      mode = "files";
      while (i + 1 < args.length && !args[i + 1].startsWith("--")) {
        explicitFiles.push(args[++i]);
      }
    } else if (!a.startsWith("--") && mode === "git") {
      baseRef = a;
    }
  }

  let targetFiles = [];
  if (mode === "all") {
    targetFiles = listAllSurqlFiles(path.join(process.cwd(), "shared/sql")).map((f) =>
      path.relative(process.cwd(), f).split(path.sep).join("/"),
    );
  } else if (mode === "files") {
    targetFiles = explicitFiles;
  } else {
    const gitRes = getAddedSqlFilesFromGit(baseRef);
    if (gitRes.skipped) {
      console.log("[migration-compat] " + gitRes.reason);
      process.exit(0);
    }
    targetFiles = gitRes.files;
    if (targetFiles.length === 0) {
      console.log("[migration-compat] 无新增迁移文件，通过");
      process.exit(0);
    }
  }

  const results = checkMigrationFiles(targetFiles, process.cwd());
  const blocking = [];
  const appliedExceptions = [];

  for (const r of results) {
    if (r.exception.status === "invalid") {
      blocking.push({
        file: r.file,
        rule: "INVALID-EXCEPTION",
        target: r.file,
        message: r.exception.error,
      });
    }
    if (r.findings.length === 0) continue;
    if (r.exception.status === "valid") {
      appliedExceptions.push({
        file: r.file,
        reason: r.exception.reason,
        priorStep: r.exception.priorStep,
        findings: r.findings,
      });
    } else {
      blocking.push(...r.findings);
    }
  }

  if (jsonOut) {
    console.log(JSON.stringify({ totalFiles: results.length, blocking, appliedExceptions }, null, 2));
    process.exit(blocking.length > 0 ? 1 : 0);
  }

  for (const exc of appliedExceptions) {
    const summary = exc.findings.map((f) => f.rule + "(" + f.target + ")").join(", ");
    console.log("[migration-compat] EXCEPTION " + exc.file + ":");
    console.log("  reason: " + exc.reason);
    console.log("  prior-step: " + exc.priorStep);
    console.log("  bypassed: " + summary);
  }

  if (blocking.length === 0) {
    console.log(
      "[migration-compat] 检查通过（共检查 " +
        results.length +
        " 个迁移文件，应用例外 " +
        appliedExceptions.length +
        " 个）。",
    );
    process.exit(0);
  }

  for (const item of blocking) {
    console.error("[migration-compat] FAIL [" + item.rule + "] " + item.file + " (" + item.target + "): " + item.message);
  }
  console.error(
    "\n[migration-compat] 共发现 " +
      blocking.length +
      " 处不兼容迁移改动。如确属两步迁移的第二步（清理旧结构），请在迁移文件顶部添加结构化例外注释：\n  -- migration-compat-exception: reason=<原因说明> | prior-step=<前一步版本/PR/迁移>",
  );
  process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
