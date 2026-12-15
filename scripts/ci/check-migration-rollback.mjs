// 迁移可回滚性 CI 门禁：对 PR 新增的 shared/sql/**/*.surql 迁移文件，
// 拦住「旧版本二进制跑在新 schema 上会出错」的 contract 型操作。
// 回滚语义：迁移在 boot/激活期前向执行且不可撤销——回滚代码不会回退 schema，
// 旧二进制面对的是更新的 schema。危险操作：
//   1. REMOVE TABLE/FIELD/INDEX/PARAM/FUNCTION：旧代码仍写这些字段时，
//      SCHEMAFULL 表直接拒绝写入（079 实证模式）
//   2. DEFINE FIELD/TABLE OVERWRITE：可能收紧类型或权限——机器不可判，一律要求人工标注
//   3. 在预存表上新增必填字段（非 option 且无 DEFAULT）：旧代码 INSERT 不含该字段即报错
// 安全操作（放行）：新增表、新增 option<> 或带 DEFAULT 的字段、新增索引、
//   REMOVE EVENT（移除强制约束是放宽方向）、枚举值域扩宽（机器不可判，归入 2 要求标注）
// 豁免：文件头注释含 `-- rollback-impact: reviewed` 加理由时降级为警告输出——
// 用于「已确认无消费者的内部表」「紧随上一版本的热修」等人工判定场景。
// 用法: node scripts/ci/check-migration-rollback.mjs [base-ref]
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const base = process.argv[2] ?? "origin/main";
let mergeBase;
try {
  mergeBase = execSync(`git merge-base ${base} HEAD`, { encoding: "utf8" }).trim();
} catch {
  console.error(`[migration-rollback] 无法解析 base ${base}，跳过（非 PR 环境）`);
  process.exit(0);
}

const diff = execSync(`git diff --diff-filter=A --name-only ${mergeBase} HEAD -- shared/sql/`, { encoding: "utf8" }).trim();
const added = diff ? diff.split("\n").filter((f) => f.endsWith(".surql")) : [];
if (added.length === 0) {
  console.log("[migration-rollback] 无新增迁移文件，通过");
  process.exit(0);
}

const findings = [];
for (const file of added) {
  const src = readFileSync(file, "utf8");
  const reviewed = /--\s*rollback-impact:\s*reviewed/i.test(src);
  const newTables = new Set(
    [...src.matchAll(/DEFINE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:OVERWRITE\s+)?(\w+)/gi)].map((m) => m[1]),
  );
  // 1) REMOVE（EVENT 除外——移除约束是放宽方向）
  for (const m of src.matchAll(/^\s*REMOVE\s+(TABLE|FIELD|INDEX|PARAM|FUNCTION|ANALYZER)\b[^;]*/gim)) {
    findings.push({ file, kind: "REMOVE", detail: m[0].trim().slice(0, 100), reviewed });
  }
  // 2) DEFINE ... OVERWRITE（机器不可判收紧/放宽，一律要求标注）
  for (const m of src.matchAll(/^\s*DEFINE\s+(?:TABLE|FIELD|INDEX)\s+OVERWRITE\b[^;]{0,80}/gim)) {
    findings.push({ file, kind: "DEFINE-OVERWRITE", detail: m[0].trim().slice(0, 100), reviewed });
  }
  // 3) 预存表必填新字段（嵌套/通配路径不判——数组元素的必填性由父级决定，误报多）
  for (const m of src.matchAll(/DEFINE\s+FIELD\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s+ON\s+(?:TABLE\s+)?(\w+)\s+TYPE\s+(?!option<)(\S+?)(?=[\s;])(?![^;]*?DEFAULT)/gis)) {
    const [, fld, tbl] = m;
    if (!newTables.has(tbl) && !fld.includes(".")) {
      findings.push({ file, kind: "REQUIRED-FIELD-ON-EXISTING", detail: `${tbl}.${fld} TYPE ${m[3]}`, reviewed });
    }
  }
}

if (findings.length === 0) {
  console.log(`[migration-rollback] ${added.length} 个新迁移全部为 expand 型，通过`);
  process.exit(0);
}

const blocking = findings.filter((f) => !f.reviewed);
for (const f of findings) {
  const tag = f.reviewed ? "WARN(已标注)" : "BLOCK";
  console.log(`[migration-rollback] ${tag} ${f.kind} ${f.file}: ${f.detail}`);
}
if (blocking.length > 0) {
  console.error(`\n[migration-rollback] ${blocking.length} 处 contract 型操作未标注回滚影响。
若非 contract（如枚举扩域、无消费者内部表的热修），请在文件头加一行：
  -- rollback-impact: reviewed <一句话理由：旧代码为何不受影响>
若确为 contract，按 expand-contract 规范拆分：expand 先行发布，contract 至少延后一个版本单独发布。
参见 docs/runbooks/production-release.md 与迁移可回滚性审计。`);
  process.exit(1);
}
console.log("[migration-rollback] 全部 contract 型操作已人工标注，警告通过");
