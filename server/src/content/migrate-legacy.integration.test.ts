import { describe, expect, test } from "bun:test";
import { RecordId, Surreal } from "surrealdb";
import { loadPlatformContentScripts } from "@surreal-ck/shared/platform-content-schema";
import { migrateLegacyPlatformContent, migrateLegacyPlatformContentIfNeeded, assertLegacyContentMigrated, legacyContentMigrationCompleted } from "./migrate-legacy";
import { ensurePlatformContentSchema } from "./schema";

const localTest = test.skipIf(process.env.RUN_LOCAL_PLATFORM_CONTENT_TESTS !== "1");

describe("legacy content migration", () => {
  localTest("resumes after a partial copy and verifies IDs, body hash and publication state", async () => {
    const namespace = `content_migrate_${crypto.randomUUID().replaceAll("-", "")}`;
    const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8999/rpc";
    const source = new Surreal();
    const target = new Surreal();
    const authentication = { username: "root", password: "root" };
    await source.connect(url, { namespace: "main", database: "main", authentication });
    await source.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`);
    await source.use({ namespace });
    await source.query("DEFINE DATABASE IF NOT EXISTS _system; DEFINE DATABASE IF NOT EXISTS platform_content;");
    await source.use({ namespace, database: "_system" });
    await target.connect(url, { namespace, database: "platform_content", authentication });
    try {
      await expect(assertLegacyContentMigrated(source, target)).resolves.toBeUndefined();
      const scripts = await loadPlatformContentScripts();
      for (const script of scripts.filter((script) => script.version < 5)) await source.query(script.sql);
      await ensurePlatformContentSchema(target, { namespace, database: "platform_content" });
      await source.query(`
        CREATE content_source:fixture CONTENT {
          source_key: "fixture", label: "测试来源", base_url: "https://example.invalid",
          status: "active", allowed_actions: ["submit", "publish"]
        };
        CREATE content_item:fixture CONTENT {
          public_id: "item-stable", kind: "legislation", publication_status: "published",
          publication_revision: 1
        };
        CREATE content_version:fixture CONTENT {
          public_id: "version-stable", item: content_item:fixture, revision: 1,
          source: content_source:fixture, source_url: "https://example.invalid/law",
          fetched_at: time::now(), title: "测试法规", body_text: "第一条 测试",
          body_sha256: "fixture-hash", source_form: "full_text", evidence: [],
          field_issues: [], processing: {}, content_kind_payload: { precise_counter: 9007199254740993 },
          created_by_subject: "operator:fixture"
        };
        UPDATE content_item:fixture SET current_version = content_version:fixture;
        CREATE legal_article_version:fixture CONTENT {
          regulation_version: content_version:fixture, local_key: "article-1",
          label: "第一条", hierarchy_path: [], body_text: "第一条 测试"
        };
        CREATE content_citation:fixture CONTENT {
          document_version: content_version:fixture, local_citation_key: "citation-1",
          relation_kind: "explicit_citation", speaker: "court",
          quoted_text: "第一条", locator: {}, resolution: "verified", candidates: []
        };
        CREATE citation_resolution:fixture CONTENT {
          citation: content_citation:fixture, revision: 1, status: "verified",
          candidates: [], verified_by_subject: "operator:fixture"
        };
        RELATE content_citation:fixture->cites_article->legal_article_version:fixture
          CONTENT { resolution_revision: citation_resolution:fixture };
      `);
      // Fixed keys catch the delimiter bug deterministically in both relation tables.
      // Identical-looking integer and string keys must remain distinct records.
      const from = new RecordId("content_citation", "fixture");
      const resolution = new RecordId("citation_resolution", "fixture");
      const relations = [
        { table: "cites_article", to: new RecordId("legal_article_version", "fixture") },
        { table: "cites_legislation", to: new RecordId("content_version", "fixture") },
      ] as const;
      const fixedKeys = ["plain_key", "1xtusun78z16t6lyfk7w", "123", 123n, ["typed", 7n]] as const;
      for (const { table, to } of relations) {
        for (const key of fixedKeys) {
          const edge = new RecordId(table, Array.isArray(key) ? [...key] : key);
          await source.relate(from, edge, to, { resolution_revision: resolution });
        }
      }
      await expect(assertLegacyContentMigrated(source, target)).rejects.toThrow();
      let injected = false;
      await expect(migrateLegacyPlatformContent({
        source,
        target: {
          query: (sql, params) => target.query(sql, params),
          select: (id) => target.select(id),
          create(id) {
            if (!injected && String(id) === "content_item:fixture") {
              injected = true;
              throw new Error("injected copy interruption");
            }
            return target.create(id);
          },
          relate: (from, edge, to, data) => target.relate(from, edge, to, data),
          upsert: (id) => target.upsert(id),
        },
        writesFrozen: true,
      })).rejects.toThrow("injected copy interruption");
      // Interrupt again after an actual edge has been persisted, then resume.
      let copiedEdges = 0;
      await expect(migrateLegacyPlatformContent({
        source,
        target: {
          query: (sql, params) => target.query(sql, params),
          select: (id) => target.select(id),
          create: (id) => target.create(id),
          async relate(from, edge, to, data) {
            if (copiedEdges === 1) throw new Error("injected relation copy interruption");
            const saved = await target.relate(from, edge, to, data);
            copiedEdges += 1;
            return saved;
          },
          upsert: (id) => target.upsert(id),
        },
        writesFrozen: true,
      })).rejects.toThrow("injected relation copy interruption");
      expect(copiedEdges).toBe(1);
      const [partialEdges] = await target.query<[RecordId[]]>("SELECT VALUE id FROM cites_article;");
      expect(partialEdges).toHaveLength(1);
      await expect(legacyContentMigrationCompleted(target)).resolves.toBe(false);

      const summary = await migrateLegacyPlatformContent({ source, target, writesFrozen: true });
      expect(summary.content_source).toBe(1);
      expect(summary.content_item).toBe(1);
      expect(summary.content_version).toBe(1);
      expect(summary.cites_article).toBe(fixedKeys.length + 1); // includes the random legacy edge
      expect(summary.cites_legislation).toBe(fixedKeys.length);
      await expect(migrateLegacyPlatformContent({ source, target, writesFrozen: true })).resolves.toEqual(summary);
      await expect(legacyContentMigrationCompleted(target)).resolves.toBe(true);
      await expect(assertLegacyContentMigrated(source, target)).resolves.toBeUndefined();

      type Edge = { id: RecordId; in: RecordId; out: RecordId; resolution_revision: RecordId };
      for (const { table, to } of relations) {
        for (const key of fixedKeys) {
          const id = new RecordId(table, Array.isArray(key) ? [...key] : key);
          const [sourceRow] = await source.query<[Edge[]]>("SELECT * FROM $id;", { id });
          const [targetRow] = await target.query<[Edge[]]>("SELECT * FROM $id;", { id });
          expect(sourceRow).toHaveLength(1);
          expect(targetRow).toHaveLength(1);
          const original = sourceRow[0]!;
          const migrated = targetRow[0]!;
          expect(original.id.table.name).toBe(table);
          expect(migrated.id.table.name).toBe(table);
          expect(migrated.id.id).toEqual(original.id.id);
          expect(typeof migrated.id.id).toBe(typeof original.id.id);
          expect(migrated.id.equals(original.id)).toBe(true);
          expect(migrated.in.equals(from)).toBe(true);
          expect(migrated.out.equals(to)).toBe(true);
          expect(migrated.resolution_revision.equals(resolution)).toBe(true);
          if (typeof key === "string") expect(migrated.id.id).toBe(key);
          if (typeof key === "bigint") {
            expect(typeof migrated.id.id).not.toBe("string");
            expect(BigInt(String(migrated.id.id))).toBe(key);
          }
        }
        const [edgeIds] = await target.query<[RecordId[]]>("SELECT VALUE id FROM type::table($table);", { table });
        expect(edgeIds).toHaveLength(summary[table]);
      }
      const [versions] = await target.query<[{ public_id: string; body_sha256: string; content_kind_payload: { precise_counter: bigint } }[]]>(
        "SELECT public_id, body_sha256, content_kind_payload FROM content_version:fixture;",
      );
      expect(versions[0]).toMatchObject({
        public_id: "version-stable",
        body_sha256: "fixture-hash",
        content_kind_payload: { precise_counter: 9_007_199_254_740_993n },
      });
      await target.query(`CREATE content_source:post_cutover CONTENT {
        source_key: "post-cutover", label: "新库合法新增", base_url: "https://example.invalid/new",
        status: "active", allowed_actions: ["submit"]
      };`);
      await expect(assertLegacyContentMigrated(source, target)).resolves.toBeUndefined();
      await source.query("UPDATE content_source:fixture SET label = '旧库被重新改写';");
      await expect(assertLegacyContentMigrated(source, target)).rejects.toThrow("content migration mismatch");
      await source.query("UPDATE content_source:fixture SET label = '测试来源';");
      const brokenReference = `CREATE content_source_record:broken CONTENT {
        source: content_source:missing, record_key: "broken", item: content_item:fixture,
        source_url: "https://example.invalid/broken", first_seen_at: d"2026-01-01T00:00:00Z"
      };`;
      await source.query(brokenReference);
      await target.query(brokenReference);
      await expect(assertLegacyContentMigrated(source, target)).rejects.toThrow("broken migrated reference");
      await target.query("DELETE content_source_record:broken;");
      await expect(assertLegacyContentMigrated(source, target)).rejects.toThrow("content migration count mismatch");
    } finally {
      await Promise.all([source.close(), target.close()]);
    }
  });

  localTest("short-circuits on the verified marker once the target database diverges", async () => {
    const namespace = `content_migrate_${crypto.randomUUID().replaceAll("-", "")}`;
    const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8999/rpc";
    const source = new Surreal();
    const target = new Surreal();
    const authentication = { username: "root", password: "root" };
    await source.connect(url, { namespace: "main", database: "main", authentication });
    await source.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`);
    await source.use({ namespace });
    await source.query("DEFINE DATABASE IF NOT EXISTS _system; DEFINE DATABASE IF NOT EXISTS platform_content;");
    await source.use({ namespace, database: "_system" });
    await target.connect(url, { namespace, database: "platform_content", authentication });
    try {
      const scripts = await loadPlatformContentScripts();
      for (const script of scripts.filter((script) => script.version < 5)) await source.query(script.sql);
      await ensurePlatformContentSchema(target, { namespace, database: "platform_content" });
      await source.query(`
        CREATE content_source:fixture CONTENT {
          source_key: "fixture", label: "测试来源", base_url: "https://example.invalid",
          status: "active", allowed_actions: ["submit", "publish"]
        };
      `);
      await expect(migrateLegacyPlatformContentIfNeeded({ source, target, writesFrozen: true }))
        .resolves.toMatchObject({ content_source: 1 });
      // Post-cutover writes diverge the databases; a strict recount would now fail.
      await target.query(`CREATE content_source:post_cutover CONTENT {
        source_key: "post-cutover", label: "新库合法新增", base_url: "https://example.invalid/new",
        status: "active", allowed_actions: ["submit"]
      };`);
      await expect(migrateLegacyPlatformContentIfNeeded({ source, target, writesFrozen: true }))
        .resolves.toBe("already-migrated");
      await expect(migrateLegacyPlatformContentIfNeeded({ source, target, writesFrozen: false }))
        .rejects.toThrow("writes must be frozen");
    } finally {
      await Promise.all([source.close(), target.close()]);
    }
  });
});
