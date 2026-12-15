import { test, expect } from "bun:test";
import { RecordId, StringRecordId, Surreal } from "surrealdb";
import { SignJWT, generateKeyPair, exportJWK } from "jose";
import { loadPlatformContentScripts } from "@surreal-ck/shared/platform-content-schema";
import { CONTENT_SEARCH_QUERY } from "@surreal-ck/shared";
import { defineReaderFixture } from "../../test/define-reader-fixture";
import { homedir } from "node:os";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { ensureSystemSchema } from "../db/system-schema";
import { SurrealProductEntitlementStore } from "../product-entitlement/store";
import { writeContentReaderProjection } from "./reader-projection";
import { createContentSearchExchangeHandler } from "./search-exchange";
import { createContentReaderExchangeHandler } from "./reader-handler";
import { teardownWorkspace } from "../test-subjects/reaper";
import { ensurePlatformContentSchema } from "./schema";
import { PLATFORM_CITATION_ROWS_QUERY, PLATFORM_CITATION_SCOPE_QUERY } from "../research/corpus-retrieval";

test("content reader development DB permissions", async () => {
  const port = 19000 + Math.floor(Math.random() * 10000);
  const password = crypto.randomUUID();
  const keys = await generateKeyPair("ES256");
  const publicKey = await exportJWK(keys.publicKey);
  const jwks = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ keys: [{ ...publicKey, kid: "fixture", alg: "ES256", use: "sig" }] }) });
  const issuer = `http://127.0.0.1:${jwks.port}`;
  const surrealBinary = process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`;
  const proc = Bun.spawn([surrealBinary, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "test", "--pass", password, "memory"], { stdout: "ignore", stderr: "ignore" });
  const root = new Surreal();
  const reader = new Surreal();
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* local startup */ }
      await Bun.sleep(50);
    }
    const url = `ws://127.0.0.1:${port}/rpc`;
    await root.connect(url);
    await root.signin({ username: "test", password });
    await root.query("DEFINE NAMESPACE test; USE NS test; DEFINE DATABASE content; USE DB content;");
    await root.use({ namespace: "test", database: "content" });
    const scripts = await loadPlatformContentScripts();
    for (const script of scripts.filter(script => script.version < 13)) await root.query(script.sql);
    await defineReaderFixture(root, { jwksUrl: `${issuer}/jwks`, issuer, audience: "fixture" }, keys.publicKey);
    await root.query(`
      CREATE content_source:s SET source_key='s', label='synthetic', base_url='https://example.invalid', status='active', allowed_actions=['publish'];
      CREATE source_license_revision:l SET source=content_source:s, revision=1, license_kind='synthetic', allowed_actions=['browse','search','read','cite','export','research','generate'], effective_from=time::now()-1h, created_by_subject='fixture';
      CREATE content_item:i SET public_id='i', kind='legislation', publication_status='published';
      CREATE content_version:v SET public_id='v', item=content_item:i, revision=1, source=content_source:s, source_url='https://example.invalid', fetched_at=time::now(), title='synthetic', body_text='synthetic body', body_sha256='fixture', source_form='full_text', evidence=[], field_issues=[], processing={}, content_kind_payload={}, created_by_subject='fixture';
      CREATE content_collection_binding:b SET item=content_item:i, collections=['core'];
      CREATE content_version:other SET public_id='other', item=content_item:i, revision=2, source=content_source:s, source_url='https://example.invalid/other', fetched_at=time::now(), title='other title', body_text='other body', body_sha256='other', source_form='full_text', evidence=[], field_issues=[], processing={}, content_kind_payload={}, created_by_subject='fixture';
      CREATE legal_article_version:a SET regulation_version=content_version:v, local_key='art-1', label='第一条', hierarchy_path=['编'], body_text='article body', locator={};
      CREATE content_citation:c SET document_version=content_version:v, local_citation_key='c1', relation_kind='explicit_citation', speaker='court', quoted_text='quoted excerpt', locator={}, resolution='verified', candidates=[];
      CREATE content_authorization_projection:p SET workspace_id='ws_test', revision='1', revision_number=1, digest='sha256:fixture', resolver_version='test', collections=['core'], content_actions=['browse'], ai_actions=[], allowed_subjects=['human'], confirmed_at=time::now(), confirmed_until=time::now()+1m, status='active';
      CREATE content_read_gate:['ws_test','content_version:v'] SET version=content_version:v, item=content_item:i, license=source_license_revision:l, workspace_id='ws_test', revision='1', actions=['browse'], ai_actions=[], source_status='active', publication_status='published', license_from=time::now()-1h, license_until=NONE, license_actions=['browse','search','read','cite','export','research','generate'], collection_matched=true, allowed_subjects=['human'], status='active';
      CREATE content_item:i2 SET public_id='i2', kind='legislation', publication_status='published';
      CREATE content_version:v2 SET public_id='v2', item=content_item:i2, revision=1, source=content_source:s, source_url='https://example.invalid/v2', fetched_at=time::now(), title='workspace two', body_text='workspace two body', body_sha256='w2', source_form='full_text', evidence=[], field_issues=[], processing={}, content_kind_payload={}, created_by_subject='fixture';
      CREATE content_authorization_projection:p2 SET workspace_id='ws_other', revision='1', revision_number=1, digest='sha256:other', resolver_version='test', collections=['core'], content_actions=['read'], ai_actions=[], allowed_subjects=['human-two'], confirmed_at=time::now(), confirmed_until=time::now()+1m, status='active';
      CREATE content_read_gate:['ws_other','content_version:v2'] SET version=content_version:v2, item=content_item:i2, license=source_license_revision:l, workspace_id='ws_other', revision='1', actions=['read'], ai_actions=[], source_status='active', publication_status='published', license_from=time::now()-1h, license_until=NONE, license_actions=['browse','search','read','cite','export','research','generate'], collection_matched=true, allowed_subjects=['human-two'], status='active';
      CREATE ingestion_batch:staging_fixture SET public_id='staging-fixture', actor_subject='operator:fixture', idempotency_key='fixture', request_digest='digest', contract_version='1', request={}, source_license_snapshot={}, status='ready';
      CREATE platform_content_audit_event:audit_fixture SET kind='batch_received', actor_subject='operator:fixture', details={marker:'audit-secret'};
    `);
    // Test actual migration after published citations already exist.
    await root.query("UPSERT platform_content_schema_version:current CONTENT { version: 12, applied_at: time::now() };");
    expect((await ensurePlatformContentSchema(root, { namespace: "test", database: "content" })).appliedVersions).toEqual([13]);
    expect(await root.query("SELECT VALUE citation FROM content_citation_retrieval;"))
      .toEqual([[new RecordId("content_citation", "c")]]);
    await root.query(`CREATE content_citation:outside SET document_version=content_version:other, local_citation_key='other',
      relation_kind='explicit_citation', speaker='court', quoted_text='not allowed', locator={}, resolution='verified', candidates=[];`);
    expect(await root.query("SELECT VALUE citation FROM content_citation_retrieval ORDER BY citation ASC;"))
      .toEqual([[new RecordId("content_citation", "c"), new RecordId("content_citation", "outside")]]);
    const issue = (subject = "human", revision = "1", lifetime = "60s", workspace = "ws_test") =>
      new SignJWT({ ns: "test", db: "content", ac: "content_reader", workspace_id: workspace, entitlement_revision: revision, RL: ["Owner"] })
        .setSubject(subject).setIssuer(issuer).setAudience("fixture").setExpirationTime(lifetime).setIssuedAt()
        .setProtectedHeader({ alg: "ES256", kid: "fixture" }).sign(keys.privateKey);
    const token = await issue();
    await reader.connect(url, { namespace: 'test', database: 'content' });
    await reader.authenticate(token);
    const rows = await reader.query("SELECT title, body_text FROM content_version;");
    expect(rows).toEqual([[expect.objectContaining({ title: 'synthetic' })]]);
    expect(JSON.stringify(rows)).not.toContain('synthetic body');

    // The canonical key is only an address, never authority. Reject corruption,
    // inactive / mismatched revision or a removed actor even when the key matches.
    const gate = 'content_read_gate:["ws_test","content_version:v"]';
    for (const [field, bad, original] of [
      ["workspace_id", "'ws_wrong'", "'ws_test'"], ["version", "content_version:other", "content_version:v"],
      ["revision", "'old'", "'1'"], ["status", "'closed'", "'active'"],
      ["allowed_subjects", "['not-human']", "['human']"],
    ] as const) {
      await root.query(`UPDATE ${gate} SET ${field}=${bad};`);
      expect(await reader.query("SELECT title FROM content_version:v;")).toEqual([[]]);
      await root.query(`UPDATE ${gate} SET ${field}=${original};`);
      expect(await reader.query("SELECT title FROM content_version:v;")).toEqual([[{ title: "synthetic" }]]);
    }

    const system = new Surreal();
    const sync = new Surreal();
    try {
      await system.connect(url);
      await system.signin({ username: "test", password });
      await system.use({ namespace: "test" });
      await ensureSystemSchema(system, { namespace: "test" });
      await system.query(`
        CREATE workspace:entitlement SET db_name = "ws_test", owner_subject = "human",
          slug = "entitlement", name = "Entitlement fixture", status = "active";
        CREATE workspace_product_entitlement:old SET workspace = workspace:entitlement, revision = 1,
          digest = "sha256:fixture", resolver_version = "test", summary = "Authorized",
          base_source_kind = "none", content_collections = [{ collection_key: "core", display_name: "Core" }],
          content_actions = ["browse"], content_sources = [], ai_actions = [], features = [], correlation_id = "fixture";
        CREATE workspace_product_entitlement:next SET workspace = workspace:entitlement, revision = 2,
          digest = "sha256:replacement", resolver_version = "test", summary = "Not authorized",
          base_source_kind = "none", content_collections = [], content_actions = [],
          content_sources = [], ai_actions = [], features = [], correlation_id = "read";
        UPDATE workspace:entitlement SET current_product_entitlement = workspace_product_entitlement:old;
      `);
      const store = new SurrealProductEntitlementStore(async () => system, "test", false, undefined, "content");
      expect((await store.currentSnapshot("workspace:entitlement"))?.revision).toBe(1);
      const initial = await store.contentSnapshot("workspace:entitlement");
      expect(initial?.revision).toBe(1);
      expect(typeof initial?.generation).toBe("string");
      expect(await reader.query("SELECT title FROM content_version:v;")).toEqual([[{ title: "synthetic" }]]);

      const tx = await system.beginTransaction();
      const transactionStore = new SurrealProductEntitlementStore(
        async () => ({ async query(sql, vars) { return await tx.query(sql, vars).collect(); } }),
        "test", true, undefined, "content",
      );
      try {
        await transactionStore.pointWorkspace("workspace:entitlement", "workspace_product_entitlement:next");
      } finally { await tx.cancel(); }
      expect((await store.contentSnapshot("workspace:entitlement"))?.generation).toBe(initial?.generation);
      expect(await reader.query("SELECT title FROM content_version:v;")).toEqual([[{ title: "synthetic" }]]);

      await store.pointWorkspace("workspace:entitlement", "workspace_product_entitlement:next");
      expect((await store.currentSnapshot("workspace:entitlement"))?.revision).toBe(2);
      expect(await reader.query("SELECT title FROM content_version:v;")).toEqual([[]]);
      const pass = crypto.randomUUID();
      await root.query(`
        CREATE content_projection_identity:server SET active = true;
        CREATE content_projection_credential:server SET secret_hash = crypto::argon2::generate($pass);
      `, { pass });
      await sync.connect(url, { namespace: "test", database: "content" });
      await sync.signin({ namespace: "test", database: "content", access: "content_projection_sync", variables: { pass } });
      const now = Math.floor(Date.now() / 1000);
      await expect(writeContentReaderProjection(sync, {
        workspaceId: "ws_test", revision: `1:${initial!.generation}`, revisionNumber: 1, digest: "sha256:fixture",
        generation: initial!.generation, resolverVersion: "test", collections: ["core"],
        contentActions: ["browse"], aiActions: [], allowedSubjects: ["human"],
        confirmedUntilSeconds: now + 60, versionId: "content_version:v", itemId: "content_item:i",
        licenseId: "source_license_revision:l", gateActions: ["browse"], gateAiActions: [], sourceStatus: "active",
        publicationStatus: "published", licenseFromSeconds: now - 60, licenseUntilSeconds: null, licenseActions: ["browse"],
      })).rejects.toThrow("content-entitlement-changed");
      const rootSession = async (database: string) => ({
          async query(_sql: string, params?: Record<string, unknown>) {
            const workspaceId = typeof params?.db === "string" && params.db.startsWith("ws_race_")
              ? `workspace:${params.db}` : "workspace:entitlement";
            return database === "_system"
              ? [[{ subject: "human", workspace: { id: workspaceId, status: "active" } }]]
              : [[{ id: "user:human" }]];
          },
      });
      const idp = { async exchangeContentReaderScope(): Promise<never> { throw new Error("unexpected IdP exchange"); } };
      const exchange = createContentSearchExchangeHandler({
        rootSession,
        contentSession: async () => sync,
        entitlementStore: store,
        rolloutGates: async () => "enabled",
        idp,
      });
      const exchangeReader = createContentReaderExchangeHandler({
        getSystemDb: () => rootSession("_system"),
        getWorkspaceDb: rootSession,
        getContentDb: async () => sync,
        entitlementStore: store,
        rolloutGates: async () => "enabled",
        idpContentReader: idp,
      });
      expect(await exchange({ subject: "human", raw: { db: "ws_test", exp: now + 60 }, rawToken: "fixture" }, {}))
        .toEqual({ ok: false, error: "action_denied" });
      expect(await system.query('SELECT reason, entitlement.revision AS revision FROM product_entitlement_audit WHERE action = "content_revoke";'))
        .toEqual([[{ reason: "read", revision: 2 }]]);
      const makeLegacyProjection = () => root.query(`
        UPDATE content_authorization_projection:p SET status = "active", confirmed_at = time::now() - 10m,
          confirmed_until = time::now() - 1s, content_actions = ["search", "read"];
        UPDATE content_read_gate:['ws_test','content_version:v'] SET status = "active", actions = ["search", "read"];
      `);
      await root.query(`
        DELETE content_entitlement_authority:["ws_test"];
        UPDATE content_item:i SET current_version = content_version:v;
        CREATE content_publication_projection:p SET item = content_item:i, version = content_version:v,
          searchable_text = "synthetic", indexed_at = time::now(), publication_revision = 1;
      `);
      await makeLegacyProjection();
      const searchCaller = { subject: "human", raw: { db: "ws_test", exp: now + 60 }, rawToken: "fixture" };
      const filters = { keyword: "", kind: "all", from: "", until: "", jurisdiction: "", effective: "" };
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await exchange(searchCaller, {})).toEqual({ ok: false, error: "action_denied" });
      }
      expect(await reader.query("SELECT body_text FROM content_version:v;")).toEqual([[]]);
      expect(await reader.query(CONTENT_SEARCH_QUERY, filters)).toEqual([[]]);
      expect(await system.query('SELECT reason, entitlement.revision AS revision FROM product_entitlement_audit WHERE reason = "reconcile";'))
        .toEqual([[{ reason: "reconcile", revision: 2 }]]);

      await system.query(`
        CREATE workspace_product_entitlement:rescope SET workspace = workspace:entitlement, revision = 3,
          digest = "sha256:rescope", resolver_version = "test", summary = "Different scope",
          base_source_kind = "none", content_collections = [{ collection_key: "other", display_name: "Other" }],
          content_actions = ["search", "read"], content_sources = [], ai_actions = [], features = [], correlation_id = "read";
        UPDATE workspace:entitlement SET current_product_entitlement = workspace_product_entitlement:rescope;
      `);
      await makeLegacyProjection();
      expect(await exchangeReader(searchCaller, { contentPublicId: "v" })).toEqual({ ok: false, error: "collection_denied" });
      expect(await root.query("SELECT status FROM content_authorization_projection:p;")).toEqual([[{ status: "closed" }]]);
      await makeLegacyProjection();
      expect(await exchange(searchCaller, {})).toEqual({ status: "empty" });
      expect(await reader.query("SELECT body_text FROM content_version:v;")).toEqual([[]]);
      expect(await reader.query(CONTENT_SEARCH_QUERY, filters)).toEqual([[]]);
      const concurrentReader = new Surreal();
      try {
        await concurrentReader.connect(url, { namespace: "test", database: "content" });
        for (let round = 0; round < 3; round++) {
          const workspaceDb = `ws_race_${round}`;
          const workspace = new RecordId("workspace", workspaceDb);
          const previous = new RecordId("workspace_product_entitlement", `${workspaceDb}_previous`);
          const next = new RecordId("workspace_product_entitlement", `${workspaceDb}_next`);
          await system.query(`
            CREATE $workspace SET db_name = $workspaceDb, owner_subject = "human",
              slug = $workspaceDb, name = "Concurrent revocation", status = "active";
            CREATE $previous SET workspace = $workspace, revision = 1, digest = "sha256:fixture",
              resolver_version = "test", summary = "Authorized", base_source_kind = "none",
              content_collections = [{ collection_key: "core", display_name: "Core" }],
              content_actions = ["search", "read"], content_sources = [], ai_actions = [], features = [], correlation_id = "fixture";
            CREATE $next SET workspace = $workspace, revision = 2, digest = "sha256:revoked",
              resolver_version = "test", summary = "Revoked", base_source_kind = "none",
              content_collections = [], content_actions = [], content_sources = [], ai_actions = [], features = [], correlation_id = "revoke";
            UPDATE $workspace SET current_product_entitlement = $previous;
          `, { workspace, workspaceDb, previous, next });
          const before = await store.contentSnapshot(String(workspace));
          if (!before) throw new Error("并发测试缺少初始权益快照");
          const revision = `1:${before.generation}`;
          const start = Math.floor(Date.now() / 1000);
          const write = {
            workspaceId: workspaceDb, revision, revisionNumber: 1, digest: before.digest,
            generation: before.generation, resolverVersion: "test", collections: ["core"],
            contentActions: ["search", "read"], aiActions: [], allowedSubjects: ["human"],
            confirmedUntilSeconds: start + 60, versionId: "content_version:v", itemId: "content_item:i",
            licenseId: "source_license_revision:l", gateActions: ["search", "read"], gateAiActions: [],
            sourceStatus: "active" as const, publicationStatus: "published",
            licenseFromSeconds: start - 60, licenseUntilSeconds: null, licenseActions: ["search", "read"],
          };
          await writeContentReaderProjection(sync, write);
          await concurrentReader.authenticate(await issue("human", revision, "60s", workspaceDb));
          expect(await concurrentReader.query("SELECT body_text FROM content_version:v;"))
            .toEqual([[{ body_text: "synthetic body" }]]);

          const [revocation, renewal] = await Promise.all([system.beginTransaction(), sync.beginTransaction()]);
          const revokingStore = new SurrealProductEntitlementStore(
            async () => ({ async query(sql, vars) { return await revocation.query(sql, vars).collect(); } }),
            "test", true, undefined, "content",
          );
          // 保留生产事务体，等两个连接都写完再同时发出 COMMIT。
          const commits = await (async () => {
            try {
              await Promise.all([
                revokingStore.pointWorkspace(String(workspace), String(next)),
                writeContentReaderProjection({
                  async query(sql, vars) {
                    return await renewal.query(sql.trim().replace(/^BEGIN;|COMMIT;$/gu, ""), vars).collect();
                  },
                }, { ...write, confirmedUntilSeconds: start + 120 }),
              ]);
            } catch (error) {
              await Promise.allSettled([revocation.cancel(), renewal.cancel()]);
              throw error;
            }
            return await Promise.allSettled([revocation.commit(), renewal.commit()]);
          })();
          expect(commits.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
          for (const result of commits) {
            if (result.status === "rejected" && !isAtomicConflict(result.reason)) throw result.reason;
          }
          if (commits[0]?.status === "rejected") {
            await store.pointWorkspace(String(workspace), String(next));
          }
          expect((await store.currentSnapshot(String(workspace)))?.revision).toBe(2);
          const scope = { workspaceDb, authority: new RecordId("content_entitlement_authority", [workspaceDb]) };
          const assertClosed = async () => {
            expect(await root.query(`
              SELECT status FROM content_authorization_projection WHERE workspace_id = $workspaceDb;
              SELECT status FROM content_read_gate WHERE workspace_id = $workspaceDb;
              SELECT revision, digest FROM $authority;
            `, scope)).toEqual([
              [{ status: "closed" }], [{ status: "closed" }], [{ revision: 2, digest: "sha256:revoked" }],
            ]);
            expect(await concurrentReader.query("SELECT body_text FROM content_version:v;")).toEqual([[]]);
          };
          await assertClosed();
          await expect(writeContentReaderProjection(sync, write)).rejects.toThrow("content-entitlement-changed");
          expect(await exchange({ ...searchCaller, raw: { db: workspaceDb, exp: start + 60 } }, {}))
            .toEqual({ ok: false, error: "action_denied" });
          await assertClosed();
          await root.query(`
            DELETE content_authorization_projection WHERE workspace_id = $workspaceDb;
            DELETE content_read_gate WHERE workspace_id = $workspaceDb;
          `, scope);
        }
      } finally { await concurrentReader.close(); }
      await system.query(`
        DEFINE DATABASE ws_lifecycle;
        INSERT INTO user_workspace_index { subject: "human", workspace: workspace:entitlement,
          db_name: "ws_lifecycle", role: "admin" };
        CREATE workspace_product_entitlement:renewed SET workspace = workspace:entitlement, revision = 4,
          digest = "sha256:renewed", resolver_version = "test", summary = "Renewed",
          base_source_kind = "none", content_collections = [{ collection_key: "core", display_name: "Core" }],
          content_actions = ["search", "read"], content_sources = [], ai_actions = [], features = [], correlation_id = "fixture";
        UPDATE workspace:entitlement SET current_product_entitlement = workspace_product_entitlement:renewed, db_name = "ws_lifecycle",
          test_origin = "fixture", test_expires_at = time::now();
      `);
      const workspace = new Surreal();
      try {
        await workspace.connect(url);
        await workspace.signin({ username: "test", password });
        await workspace.use({ namespace: "test", database: "ws_lifecycle" });
        await workspace.query('CREATE user:human SET kind = "human", subject = "human";');
        const attachedExchange = (onIssue: () => Promise<unknown>) => createContentSearchExchangeHandler({
          rootSession: async (database) => database === "_system" ? system : workspace,
          contentSession: async () => sync,
          entitlementStore: store,
          rolloutGates: async () => "enabled",
          idp: { async exchangeContentReaderScope() {
            await onIssue();
            return { accessToken: "fixture", expiresIn: 10 };
          } },
        });
        const caller = { ...searchCaller, raw: { db: "ws_lifecycle", exp: Math.floor(Date.now() / 1000) + 600 } };
        const queryStatuses = async () => [
          await root.query('SELECT VALUE status FROM content_authorization_projection WHERE workspace_id = "ws_lifecycle";'),
          await root.query('SELECT VALUE status FROM content_read_gate WHERE workspace_id = "ws_lifecycle";'),
        ];
        const movePointer = (snapshot: string) => store.pointWorkspace("workspace:entitlement", snapshot);
        await system.query(`
          CREATE workspace_product_entitlement:revoked SET workspace = workspace:entitlement, revision = 5,
            digest = "sha256:revoked", resolver_version = "test", summary = "Revoked", base_source_kind = "none",
            content_collections = [], content_actions = [], content_sources = [], ai_actions = [], features = [],
            correlation_id = "fixture";
        `);
        expect(await attachedExchange(async () => {})(caller, {})).toMatchObject({ status: "ready" });
        expect(await queryStatuses()).toEqual([[["active"]], [["active"]]]);
        await expect(attachedExchange(() => movePointer("workspace_product_entitlement:revoked"))(caller, {}))
          .rejects.toMatchObject({ status: 503 });
        expect(await queryStatuses()).toEqual([[["closed"]], [["closed"]]]);
        await system.query("UPDATE workspace:entitlement SET current_product_entitlement = workspace_product_entitlement:renewed;");
        expect(await attachedExchange(async () => {})(caller, {})).toMatchObject({ status: "ready" });
        expect(await queryStatuses()).toEqual([[["active"]], [["active"]]]);

        const drop = () => teardownWorkspace({
          systemDb: system,
          dropDatabase: async () => {
            expect(await queryStatuses()).toEqual([[["closed"]], [["closed"]]]);
            expect(await store.contentSnapshot("workspace:entitlement")).toBeNull();
            await system.query("REMOVE DATABASE ws_lifecycle;");
          },
        }, new StringRecordId("workspace:entitlement"), "ws_lifecycle", "content");
        await expect(attachedExchange(drop)(caller, {})).rejects.toMatchObject({ status: 503 });
        expect(await queryStatuses()).toEqual([[["closed"]], [["closed"]]]);
        expect(await system.query("SELECT id FROM workspace:entitlement;")).toEqual([[]]);
        await system.query(`
          INSERT INTO user_workspace_index { subject: "human", workspace: workspace:entitlement,
            db_name: "ws_lifecycle", role: "admin" };
        `);
        expect(await attachedExchange(async () => { throw new Error("unexpected IdP exchange"); })(caller, {}))
          .toEqual({ ok: false, error: "workspace_inactive" });
        expect(await queryStatuses()).toEqual([[["closed"]], [["closed"]]]);
        expect(await root.query("SELECT VALUE status FROM content_read_gate:['ws_other','content_version:v2'];")).toEqual([["active"]]);
      } finally { await workspace.close(); }
    } finally { await sync.close(); await system.close(); }
    expect(await reader.query("SELECT title FROM content_version:v;")).toEqual([[]]);
    expect(await root.query("SELECT status FROM content_authorization_projection:p;")).toEqual([[{ status: "closed" }]]);
    expect(await root.query("SELECT status FROM content_read_gate:['ws_test','content_version:v'];")).toEqual([[{ status: "closed" }]]);
    expect(await root.query("SELECT status FROM content_authorization_projection:p2;")).toEqual([[{ status: "active" }]]);
    expect(await root.query("SELECT status FROM content_read_gate:['ws_other','content_version:v2'];")).toEqual([[{ status: "active" }]]);
    await root.query(`
      UPDATE content_authorization_projection:p SET status = "active", confirmed_at = time::now(), confirmed_until = time::now() + 1m;
      UPDATE content_read_gate:['ws_test','content_version:v'] SET status = "active";
    `);

    // 客户内容读者不能读 staging / 审计；无权限写即使静默无行，也不能改变真实数据。
    expect(await reader.query("SELECT public_id FROM ingestion_batch;")).toEqual([[]]);
    expect(await reader.query("SELECT details FROM platform_content_audit_event;")).toEqual([[]]);
    await reader.query("CREATE ingestion_batch:reader_forged CONTENT { public_id:'reader-forged', actor_subject:'attacker', idempotency_key:'forged', request_digest:'x', contract_version:'1', request:{}, source_license_snapshot:{}, status:'ready' };").catch(() => undefined);
    await reader.query("UPDATE platform_content_audit_event:audit_fixture SET details={marker:'tampered'};").catch(() => undefined);
    expect(await root.query("SELECT id FROM ingestion_batch:reader_forged;")).toEqual([[]]);
    const [auditRows] = await root.query<[Array<{ details?: { marker?: string } }>]>("SELECT details FROM platform_content_audit_event:audit_fixture;");
    expect(auditRows?.[0]?.details?.marker).toBe("audit-secret");
    const ddl = new Surreal();
    await ddl.connect(url, { namespace: "test", database: "content" });
    await ddl.authenticate(token);
    const ddlOutcome = await Promise.race([
      ddl.query("DEFINE TABLE unauthorized SCHEMALESS;").then(() => "ok", (error: unknown) => `err:${String(error)}`),
      Bun.sleep(1500).then(() => "timeout"),
    ]);
    await ddl.close();
    expect(ddlOutcome).not.toBe("ok");
    expect(JSON.stringify(await root.query("INFO FOR DB;"))).not.toContain("unauthorized");
    await reader.query("UPDATE content_authorization_projection SET status='closed';");
    expect((await root.query<Array<{ status: string }>>("SELECT status FROM content_authorization_projection;"))[0]?.[0]?.status).toBe("active");
    const citationVersion = new RecordId("content_version", "v");
    const citationId = new RecordId("content_citation", "c");
    for (const actions of [["browse", "cite"], ["browse"], ["read"], ["cite"], ["export"], ["search"], []]) {
      await root.query("UPDATE content_authorization_projection:p SET content_actions=$actions; UPDATE content_read_gate:['ws_test','content_version:v'] SET actions=$actions;", { actions });
      const result = await reader.query("SELECT title, body_text, evidence, created_by_subject FROM content_version:v;");
      const body = JSON.stringify(result);
      expect(body.includes("synthetic body")).toBe(actions.includes("read"));
      expect(body.includes("other body")).toBe(false);
      expect(body.includes('"title"')).toBe(actions.includes("browse") || actions.includes("search"));
      expect(body.includes("evidence")).toBe(false);
      expect(body.includes("created_by_subject")).toBe(false);
      const article = JSON.stringify(await reader.query("SELECT body_text, source_locator FROM legal_article_version:a;"));
      const citation = JSON.stringify(await reader.query("SELECT quoted_text, treatment_evidence FROM content_citation:c;"));
      expect(article.includes("article body")).toBe(actions.includes("read"));
      expect(citation.includes("quoted excerpt")).toBe(actions.includes("cite"));
      expect(article.includes("source_locator") || citation.includes("treatment_evidence")).toBe(false);
      const [pointers] = await reader.query(PLATFORM_CITATION_SCOPE_QUERY, { version: citationVersion });
      expect(pointers).toEqual(actions.includes("browse") && actions.includes("cite") ? [citationId] : []);
      if (actions.includes("browse") && actions.includes("cite")) {
        const [plan] = await reader.query(PLATFORM_CITATION_SCOPE_QUERY.replace("TIMEOUT 3s", "EXPLAIN"), { version: citationVersion });
        expect(JSON.stringify(plan)).toContain('"IndexScan"');
        expect(JSON.stringify(plan)).not.toContain('"TableScan"');
        const authorizedRows = await reader.query(PLATFORM_CITATION_ROWS_QUERY, {
          version: citationVersion, citations: [citationId, new RecordId("content_citation", "outside")],
        });
        expect(authorizedRows).toEqual([[{ id: citationId, quoted_text: "quoted excerpt", locator: {} }]]);
        expect(JSON.stringify(await reader.query(PLATFORM_CITATION_SCOPE_QUERY, {
          version: new RecordId("content_version", "other"),
        }))).toBe("[[]]");
        await root.query("UPDATE content_read_gate:['ws_test','content_version:v'] SET status='closed';");
        expect(await reader.query(PLATFORM_CITATION_ROWS_QUERY, { version: citationVersion, citations: pointers })).toEqual([[]]);
        await root.query("UPDATE content_read_gate:['ws_test','content_version:v'] SET status='active';");
      }
    }
    await root.query("UPDATE content_authorization_projection:p SET content_actions=['browse','read']; UPDATE content_read_gate:['ws_test','content_version:v'] SET actions=['browse','read'];");
    for (const [subject, revision, workspace] of [["other", "1", "ws_test"], ["human", "2", "ws_test"], ["human", "1", "ws_other"]]) {
      const denied = new Surreal();
      try {
        await denied.connect(url, { namespace: "test", database: "content" });
        await expect(denied.authenticate(await issue(subject, revision, "60s", workspace))).rejects.toThrow();
      } finally { await denied.close(); }
    }
    await root.query("UPDATE content_authorization_projection:p SET allowed_subjects=[]; UPDATE content_read_gate:['ws_test','content_version:v'] SET allowed_subjects=[];");
    expect(await reader.query("SELECT title FROM content_version;" )).toEqual([[]]);
    await root.query("UPDATE content_authorization_projection:p SET allowed_subjects=['human'], confirmed_until=time::now()-1s; UPDATE content_read_gate:['ws_test','content_version:v'] SET allowed_subjects=['human'];");
    expect(await reader.query("SELECT title FROM content_version:v;" )).toEqual([[]]);
    await root.query("UPDATE content_authorization_projection:p SET confirmed_until=time::now()+1m;");
    await root.query("UPDATE content_item:i SET publication_status='withdrawn'; UPDATE content_read_gate:['ws_test','content_version:v'] SET publication_status='withdrawn';");
    expect(await reader.query("SELECT title FROM content_version;" )).toEqual([[]]);
    await root.query("UPDATE content_item:i SET publication_status='published'; UPDATE content_read_gate:['ws_test','content_version:v'] SET publication_status='published';");
    await root.query("UPDATE content_read_gate:['ws_test','content_version:v'] SET license_until=time::now()-1s;");
    expect(await reader.query("SELECT title FROM content_version:v;" )).toEqual([[]]);
    await root.query("UPDATE content_read_gate:['ws_test','content_version:v'] SET license_until=NONE;");
    const other = new Surreal();
    try {
      await other.connect(url, { namespace: "test", database: "content" });
      await other.authenticate(await issue("human-two", "1", "60s", "ws_other"));
      const seen = JSON.stringify(await other.query("SELECT title, body_text FROM content_version;"));
      expect(seen.includes("workspace two body")).toBe(true);
      expect(seen.includes("synthetic body")).toBe(false);
    } finally { await other.close(); }
    const write = await reader.query("UPDATE content_version:v SET body_text='changed';").then(() => "ok", (error: unknown) => String(error));
    expect(write === "ok" || /permission|immutable|not allowed/i.test(write)).toBe(true);
    expect(JSON.stringify(await root.query("SELECT body_text FROM content_version:v;"))).toContain("synthetic body");
    expect(JSON.stringify(await root.query("SELECT body_text FROM content_version:v;"))).not.toContain("changed");
    await reader.authenticate(await issue("human", "1", "1s"));
    await Bun.sleep(1200);
    try { expect(await reader.query("SELECT title FROM content_version;" )).toEqual([[]]); }
    catch (error) { expect(String(error)).toMatch(/expir|session|auth/i); }

  } finally {
    await reader.close(); await root.close(); proc.kill(); await proc.exited; jwks.stop(true);
  }
}, 60_000);
