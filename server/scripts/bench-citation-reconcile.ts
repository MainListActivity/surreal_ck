/**
 * citation resolution reconcile 内存基准：真实 fork + 合成引用语料。
 * 用法：
 *   bun --no-env-file server/scripts/bench-citation-reconcile.ts                 # 播种 + 跑 old/new 对照
 *   bun --no-env-file server/scripts/bench-citation-reconcile.ts --run=<old|new> --db=<db> --url=<ws>  # 子进程模式
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Surreal } from "surrealdb";

const args = new Map(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, "").split("=");
  return [k, v ?? "1"];
}));

function mib(bytes: number): number {
  return Math.round((bytes / 1048576) * 10) / 10;
}

// ── 子进程模式：执行一次 reconcile 并采样 RSS ─────────────────────────────
if (args.has("run")) {
  const mode = args.get("run")!;
  const dbName = args.get("db")!;
  const url = args.get("url")!;
  const db = new Surreal();
  await db.connect(url);
  await db.signin({ username: "root", password: "root" });
  await db.use({ namespace: "bench", database: dbName });

  let peak = process.memoryUsage().rss;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 50);
  timer.unref();

  const startedAt = Date.now();
  let result: unknown;
  if (mode === "new") {
    const { reconcileCitationResolutions } = await import("../src/content/citation-resolution");
    result = await reconcileCitationResolutions(db as never);
  } else {
    result = await legacyReconcile(db);
  }
  peak = Math.max(peak, process.memoryUsage().rss);
  clearInterval(timer);
  console.log(JSON.stringify({ mode, db: dbName, durationMs: Date.now() - startedAt, peakRssMiB: mib(peak), result }));
  process.exit(0);
}

/** 改前的单体实现（从 git 历史复制的原查询形状），只用于对照。 */
async function legacyReconcile(db: Surreal): Promise<unknown> {
  function rows(result: unknown): Record<string, unknown>[] {
    if (!Array.isArray(result) || !Array.isArray(result[0])) return [];
    return result[0].filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v));
  }
  const legRows = rows(await db.query(`SELECT id, public_id, title,
    content_kind_payload.legislation.versionResolution AS version_resolution,
    content_kind_payload.legislation.effectiveOn AS effective_on,
    item
    FROM content_version
    WHERE item.kind = "legislation" AND item.publication_status = "published"
    FETCH item;`));
  const artRows = rows(await db.query("SELECT id, regulation_version, label FROM legal_article_version;"));
  const citRows = rows(await db.query(`SELECT id, document_version, local_citation_key, relation_kind, raw_law_name, raw_article_label
    FROM content_citation FETCH document_version, document_version.item;`));
  const resRows = rows(await db.query("SELECT citation, revision, status, candidates FROM citation_resolution ORDER BY revision DESC;"));
  // 与生产同形：物化后再逐条规划/持久化。这里复用新代码的纯函数保证计数口径一致。
  const { planCitationResolutions } = await import("../src/content/citation-resolution");
  const obj = (v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null);
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const rid = (v: unknown) => v?.toString() ?? "";
  const legislation = legRows.flatMap((row) => {
    const item = obj(row.item);
    return [{
      recordId: row.id as never, itemId: str(item?.public_id) ?? "", versionId: str(row.public_id) ?? "",
      title: str(row.title) ?? "", versionResolution: str(row.version_resolution), effectiveOn: str(row.effective_on),
    }];
  }).filter((l) => l.itemId && l.versionId && l.title);
  const articles = artRows.flatMap((row) => [{
    recordId: row.id as never, versionRecordId: row.regulation_version as never, label: str(row.label) ?? "",
  }]).filter((a) => a.label);
  const citations = citRows.flatMap((row) => {
    const dv = obj(row.document_version);
    const item = obj(dv?.item);
    const payload = obj(dv?.content_kind_payload);
    const judgment = obj(payload?.judgment);
    const isCurrent = rid(item?.current_version) === rid(dv?.id);
    if (!isCurrent || item?.publication_status !== "published") return [];
    if (row.relation_kind !== "explicit_citation" && row.relation_kind !== "inferred_relation") return [];
    return [{
      recordId: row.id as never,
      localCitationKey: str(row.local_citation_key) ?? "",
      relationKind: row.relation_kind as "explicit_citation",
      rawLawName: str(row.raw_law_name),
      rawArticleLabel: str(row.raw_article_label),
      decidedOn: str(judgment?.decidedOn),
    }];
  }).filter((c) => c.localCitationKey);
  const latest = new Map<string, { status: never; candidates: never[]; revision: number }>();
  for (const row of resRows) {
    const citation = rid(row.citation);
    const revision = Number(row.revision);
    const current = latest.get(citation);
    if (current && current.revision >= revision) continue;
    latest.set(citation, { status: row.status as never, candidates: (row.candidates ?? []) as never[], revision });
  }
  const plans = planCitationResolutions({ citations, legislation, articles });
  // 持久化口径与新实现相同（逐 plan 事务），此处直接调用新模块的 reconcile 内部不可达，复写简化版：
  let verified = 0, proposed = 0, ambiguous = 0, unchanged = 0;
  const { StringRecordId } = await import("surrealdb");
  const candidateKey = (c: { itemId: string; versionId: string }) => `${c.itemId} ${c.versionId}`;
  const sameCandidates = (l: readonly { itemId: string; versionId: string }[], r: readonly { itemId: string; versionId: string }[]) =>
    l.map(candidateKey).sort().join("|") === r.map(candidateKey).sort().join("|");
  for (const plan of plans) {
    const current = latest.get(rid(plan.citation.recordId));
    if (current && (current.status as string) === plan.status && sameCandidates(current.candidates as never, plan.candidates)) {
      unchanged += 1;
      continue;
    }
    const resolution = new StringRecordId(`citation_resolution:${crypto.randomUUID().replaceAll("-", "")}`);
    const revision = (current?.revision ?? 0) + 1;
    const statements = [
      "BEGIN TRANSACTION;",
      "CREATE $resolution CONTENT { citation: $citation, revision: $revision, status: $status, candidates: $candidates, evidence_ref: $evidenceRef, verified_by_subject: NONE, created_at: time::now() };",
    ];
    const relationParams: Record<string, unknown> = {};
    const distinctMatches = [...new Map(plan.matches.map((m) => [`${rid(m.legislation.recordId)} ${m.article ? rid(m.article.recordId) : ""}`, m])).values()];
    distinctMatches.forEach((m, i) => {
      relationParams[`legislation_${i}`] = m.legislation.recordId;
      statements.push(`RELATE $citation->cites_legislation->$legislation_${i} SET resolution_revision = $resolution;`);
      if (m.article) {
        relationParams[`article_${i}`] = m.article.recordId;
        statements.push(`RELATE $citation->cites_article->$article_${i} SET resolution_revision = $resolution;`);
      }
    });
    statements.push("COMMIT TRANSACTION;");
    await db.query(statements.join("\n"), {
      resolution, citation: plan.citation.recordId, revision, status: plan.status,
      candidates: plan.candidates, evidenceRef: plan.evidenceRef, ...relationParams,
    });
    if (plan.status === "verified") verified += 1;
    else if (plan.status === "proposed") proposed += 1;
    else ambiguous += 1;
  }
  return { scanned: citations.length, verified, proposed, ambiguous, unchanged };
}

// ── 父进程：起 fork、播种、跑对照 ─────────────────────────────────────────
const port = 8890 + Math.floor(Math.random() * 100);
const dir = mkdtempSync(join(tmpdir(), "cite-bench-"));
const binary = args.get("binary") ?? `${process.env.HOME}/surreal-cli/surreal`;
const server = spawn(binary, ["start", "--user", "root", "--pass", "root", "--bind", `127.0.0.1:${port}`, `rocksdb:${join(dir, "db")}`], { stdio: "ignore" });
await new Promise((r) => setTimeout(r, 2500));
const url = `ws://127.0.0.1:${port}/rpc`;

const lawCount = Number(args.get("laws") ?? 60);
const docCount = Number(args.get("docs") ?? 1200);
const citationsPerDoc = Number(args.get("citations-per-doc") ?? 8);
const bodyKiB = Number(args.get("body-kib") ?? 24);

async function seed(dbName: string): Promise<void> {
  const db = new Surreal();
  await db.connect(url);
  await db.signin({ username: "root", password: "root" });
  await db.use({ namespace: "bench", database: dbName });
  await db.query(`
    DEFINE TABLE content_item SCHEMALESS; DEFINE TABLE content_version SCHEMALESS;
    DEFINE TABLE legal_article_version SCHEMALESS; DEFINE TABLE content_citation SCHEMALESS;
    DEFINE TABLE citation_resolution SCHEMALESS;
  `);
  const body = "判决事实与理由。".repeat(Math.ceil((bodyKiB * 1024) / 8));
  // 法规：lawCount 部 × 2 个生效版本
  for (let law = 0; law < lawCount; law += 1) {
    await db.query(`UPSERT content_item:law${law} CONTENT { public_id: "law-${law}", kind: "legislation", publication_status: "published", current_version: content_version:law${law}v2 };`);
    for (const ver of [1, 2]) {
      const effectiveOn = ver === 1 ? "2020-01-01" : "2023-06-01";
      await db.query(`UPSERT content_version:law${law}v${ver} CONTENT {
        public_id: "law-${law}-v${ver}", title: "测试法规第${law}号", item: content_item:law${law},
        content_kind_payload: { legislation: { versionResolution: "resolved", effectiveOn: "${effectiveOn}" } }
      };`);
      const articleStatements: string[] = [];
      for (let a = 1; a <= 15; a += 1) {
        articleStatements.push(`UPSERT legal_article_version:law${law}v${ver}a${a} CONTENT { regulation_version: content_version:law${law}v${ver}, label: "第${["一","二","三","四","五","六","七","八","九","十","十一","十二","十三","十四","十五"][a - 1]}条" };`);
      }
      await db.query(articleStatements.join("\n"));
    }
  }
  // 裁判文书：docCount 份 × citationsPerDoc 条引用，正文约 bodyKiB
  const numerals = ["一","二","三","四","五","六","七","八","九","十"];
  for (let batch = 0; batch < docCount; batch += 25) {
    const statements: string[] = [];
    for (let d = batch; d < Math.min(batch + 25, docCount); d += 1) {
      const decidedOn = d % 2 === 0 ? "2024-03-01" : "2021-02-01";
      statements.push(`UPSERT content_item:doc${d} CONTENT { public_id: "doc-${d}", kind: "judgment", publication_status: "published", current_version: content_version:doc${d}v1 };`);
      statements.push(`UPSERT content_version:doc${d}v1 CONTENT { public_id: "doc-${d}-v1", title: "判决书${d}", item: content_item:doc${d},
        content_kind_payload: { judgment: { decidedOn: "${decidedOn}", body: $body } } };`);
      for (let c = 0; c < citationsPerDoc; c += 1) {
        const law = (d + c) % lawCount;
        const article = (c % 9) + 1;
        statements.push(`UPSERT content_citation:doc${d}c${c} CONTENT { document_version: content_version:doc${d}v1,
          local_citation_key: "k${c}", relation_kind: "explicit_citation",
          raw_law_name: "《测试法规第${law}号》", raw_article_label: "第${numerals[article - 1]}条第一款" };`);
      }
    }
    await db.query(statements.join("\n"), { body });
  }
  await db.close();
}

console.log(`seeding cite_a/cite_b: laws=${lawCount} docs=${docCount} citations/doc=${citationsPerDoc} body=${bodyKiB}KiB`);
const seedStart = Date.now();
await seed("cite_a");
await seed("cite_b");
console.log(`seeded in ${Date.now() - seedStart}ms`);

function runChild(mode: string, dbName: string): Promise<{ durationMs: number; peakRssMiB: number; result: Record<string, number> }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-env-file", "server/scripts/bench-citation-reconcile.ts", `--run=${mode}`, `--db=${dbName}`, `--url=${url}`], { cwd: process.cwd() });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => process.stderr.write(d));
    child.on("exit", (code) => {
      if (code !== 0) return reject(new Error(`child ${mode}/${dbName} exited ${code}`));
      try {
        resolve(JSON.parse(out.trim().split("\n").at(-1)!));
      } catch {
        reject(new Error(`bad child output: ${out.slice(-300)}`));
      }
    });
  });
}

const oldRun = await runChild("old", "cite_a");
const newRun = await runChild("new", "cite_b");
const newSecondRun = await runChild("new", "cite_b");
server.kill();
try { rmSync(dir, { recursive: true, force: true }); } catch {}
mkdirSync(".scratch/citation-bench", { recursive: true });
const summary = {
  generatedAt: new Date().toISOString(),
  corpus: { lawCount, docCount, citationsPerDoc, totalCitations: docCount * citationsPerDoc, bodyKiB },
  old: oldRun,
  streaming: newRun,
  streamingSecondRunIdempotent: newSecondRun,
  countsMatch: JSON.stringify(oldRun.result) === JSON.stringify(newRun.result),
};
writeFileSync(".scratch/citation-bench/summary.json", JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(0);
