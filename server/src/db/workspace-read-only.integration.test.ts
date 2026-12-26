import { expect, test } from "bun:test";
import { loadTemplatePackScripts } from "@surreal-ck/shared/template-packs";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Surreal } from "surrealdb";
import { migrateAllWorkspaces } from "./migration-runner";
import { buildWorkspaceRecordPermissionAlters, materializeWorkspaceMigrationSql } from "./workspace-migration-execution";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";

const localTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");

async function withPermissionFixture(
  run: (root: Surreal, participant: Surreal, owner: Surreal, employee: Surreal, gateway: Surreal) => Promise<void>,
  packs: string[] = [],
) {
  const directory = await mkdtemp(join(tmpdir(), "ck-permission-boundary-"));
  const fork = startMemorySurrealFork(process.env.SURREAL_BINARY ?? "surreal", {
    allowAll: true,
    storage: `rocksdb:${join(directory, "data")}`,
  });
  const clients: Surreal[] = [];
  const scope = { namespace: "main", database: "ws_permission_boundary" };
  const keys = await generateKeyPair("ES256");
  const publicKey = await exportJWK(keys.publicKey);
  const jwks = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => Response.json({ keys: [{ ...publicKey, kid: "fixture", alg: "ES256" }] }),
  });
  const issuer = `http://127.0.0.1:${jwks.port}`;
  try {
    await fork.ready();
    const root = await fork.connect(scope);
    const query = (sql: string, params?: Record<string, unknown>) => root.query(sql, params).collect();
    for (const migration of await loadTemplateScripts({ oidcJwksUrl: `${issuer}/jwks` })) {
      await query(await materializeWorkspaceMigrationSql({ query }, migration));
    }
    for (const pack of await loadTemplatePackScripts({ selectedPacks: packs })) await query(pack.sql);
    const secret = crypto.randomUUID();
    await query(`
      UPSERT workspace_write_state:current SET hosted = false;
      CREATE user:owner SET email = 'owner@example.test', subject = 'owner', kind = 'human', is_admin = true;
      CREATE user:worker SET email = 'worker@example.test', subject = 'worker', kind = 'virtual',
        virtual_profile = { status: 'active' };
      CREATE user:other SET email = 'other@example.test', subject = 'other', kind = 'virtual',
        virtual_profile = { status: 'active' };
      CREATE employee_credential SET employee = user:worker, secret = $secret;
      CREATE meeting_v2_gateway:origin SET proof = $secret;
      CREATE bankruptcy_case:current SET case_name = 'fixture', supplement_fee_standard = 'original';
    `, { secret });
    async function connect() {
      const client = new Surreal();
      clients.push(client);
      await client.connect(fork.url, { ...scope, reconnect: false });
      return client;
    }
    async function jwt(ac: "admin" | "participant") {
      const token = await new SignJWT({
        ns: scope.namespace, db: scope.database, ac,
        RL: [ac === "admin" ? "Owner" : "Editor"], email: "owner@example.test",
      }).setSubject("owner").setIssuer(issuer).setExpirationTime("5m")
        .setProtectedHeader({ alg: "ES256", kid: "fixture" }).sign(keys.privateKey);
      const client = await connect();
      await client.authenticate(token);
      return client;
    }
    const participant = await jwt("participant");
    const owner = await jwt("admin");
    const employee = await connect();
    await employee.signin({ ...scope, access: "employee", variables: { subject: "worker", pass: secret } });
    const gateway = await connect();
    await gateway.signin({ ...scope, access: "meeting_v2_gateway", variables: { proof: secret } });
    await run(root, participant, owner, employee, gateway);
  } finally {
    await fork.close();
    await Promise.allSettled(clients.map(client => client.close()));
    jwks.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}

localTest.each(["核心", "核心及两包"])("降权 participant 保留成员访问但不能管理预算和案件费用 (%s)", async (mode) => {
  await withPermissionFixture(async (root, participant, owner) => {
    expect(await participant.query("SELECT VALUE is_admin FROM user:owner;").collect()).toEqual([[true]]);
    await owner.query("UPDATE office_role:project_manager SET daily_token_budget = 300000; UPDATE bankruptcy_case:current SET supplement_fee_standard = 'owner';").collect();
    await participant.query("UPDATE office_role:project_manager SET daily_token_budget = 400000;").collect();
    await participant.query("UPDATE bankruptcy_case:current SET supplement_fee_standard = 'participant';").collect();
    expect(await root.query("SELECT VALUE daily_token_budget FROM office_role:project_manager; SELECT VALUE supplement_fee_standard FROM bankruptcy_case:current;").collect())
      .toEqual([[300000], ["owner"]]);
    expect(await participant.query("UPDATE user:owner SET display_name = 'member' RETURN VALUE display_name;").collect()).toEqual([["member"]]);
    if (mode !== "核心") {
      const [templates] = await participant.query<[string[]]>("SELECT VALUE key FROM workbook_template;").collect();
      expect(templates).toContain("case");
      expect(templates).toContain("bankruptcy-claims");
      await participant.query("UPDATE workbook_template SET label = 'participant' WHERE key = 'case';").collect();
      const [labels] = await root.query<[string[]]>("SELECT VALUE label FROM workbook_template WHERE key = 'case';").collect();
      expect(labels).not.toContain("participant");
    }
  }, mode === "核心" ? [] : ["legal-starter", "bankruptcy-claims"]);
}, 30_000);

localTest.each([
  ["employee_token_usage", "day = '2026-01-01'", "calls = 1"],
  ["employee_window", "holder = 'fixture'", "holder = 'next'"],
  ["employee_effect", "effect_key = 'fixture'", "status = 'committed'"],
])("%s 只允许员工写自己的行，且不能转移归属", async (table, seed, update) => {
  await withPermissionFixture(async (root, _participant, _owner, employee) => {
    await employee.query(`CREATE ${table}:other SET employee = user:other, ${seed};`).collect()
      .catch(() => undefined);
    expect(await root.query(`SELECT * FROM ${table}:other;`).collect()).toEqual([[]]);
    expect(await employee.query(`CREATE ${table}:own SET employee = user:worker, ${seed} RETURN VALUE <string> employee;`).collect())
      .toEqual([["user:worker"]]);
    const [updated] = await employee.query<[unknown[]]>(`UPDATE ${table}:own SET ${update};`).collect();
    expect(updated).toHaveLength(1);
    await employee.query(`UPDATE ${table}:own SET employee = user:other;`).collect().catch(() => undefined);
    expect(await root.query(`SELECT VALUE <string> employee FROM ${table}:own;`).collect()).toEqual([["user:worker"]]);
  });
}, 30_000);

localTest("已认证的 participant 和 employee 按实时停用状态撤权", async () => {
  await withPermissionFixture(async (root, participant, _owner, employee) => {
    for (const session of [participant, employee]) {
      expect(await session.query("SELECT VALUE key FROM office_role:project_manager;").collect()).toEqual([["project-manager"]]);
    }
    await root.query("UPDATE user SET disabled_at = time::now() WHERE id INSIDE [user:owner, user:worker];").collect();
    for (const session of [participant, employee]) {
      expect(await session.query("SELECT VALUE key FROM office_role:project_manager;").collect()).toEqual([[]]);
    }
  });
}, 30_000);

localTest("V2 网关可操作会议房间，但不能读取业务表", async () => {
  await withPermissionFixture(async (_root, _participant, _owner, _employee, gateway) => {
    expect(await gateway.query("CREATE meeting_v2_room:fixture SET revision = 0, state = {}, expires_at = time::now() + 1h RETURN VALUE revision;").collect()).toEqual([[0]]);
    expect(await gateway.query("SELECT VALUE revision FROM meeting_v2_room:fixture;").collect()).toEqual([[0]]);
    expect(await gateway.query("UPDATE meeting_v2_room:fixture SET revision = 1 RETURN VALUE revision;").collect()).toEqual([[1]]);
    await gateway.query("DELETE meeting_v2_room:fixture RETURN NONE;").collect();
    expect(await gateway.query("SELECT VALUE revision FROM meeting_v2_room:fixture;").collect()).toEqual([[]]);
    expect(await gateway.query("SELECT VALUE key FROM office_role:project_manager;").collect()).toEqual([[]]);
  });
}, 30_000);

test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1")(
  "同一 RECORD 会话随权益截止及恢复拒绝或允许写入，并始终可读",
  async () => {
    const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
    const namespace = "main";
    const database = `readonly_${crypto.randomUUID().replaceAll("-", "")}`;
    const root = new Surreal();
    const participant = new Surreal();
    try {
      await root.connect(url, { authentication: {
        username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
        password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
      } });
      await root.query(`DEFINE NAMESPACE IF NOT EXISTS main; USE NS main; DEFINE DATABASE ${database};`);
      await root.use({ namespace, database });
      await root.query(`
        DEFINE TABLE fixture_user PERMISSIONS NONE;
        CREATE fixture_user:member;
        DEFINE ACCESS participant ON DATABASE TYPE RECORD SIGNIN (SELECT * FROM fixture_user:member)
          DURATION FOR SESSION 1h;
        DEFINE ACCESS employee ON DATABASE TYPE RECORD SIGNIN (SELECT * FROM fixture_user:member)
          DURATION FOR SESSION 1h;
        DEFINE TABLE fixture PERMISSIONS FULL;
      `);
      const migration = (await loadTemplateScripts()).find(({ version }) => version === 92)!;
      const sql = await materializeWorkspaceMigrationSql({ query: (query) => root.query(query).collect() }, migration);
      await root.query(sql);
      await participant.connect(url, { namespace, database });
      await participant.signin({ namespace, database, access: "participant", variables: {} });
      const employee = await participant.forkSession();
      await employee.signin({ namespace, database, access: "employee", variables: {} });
      await participant.query("CREATE fixture:kept SET value = 1;");
      await root.query("UPSERT workspace_write_state:current SET hosted = true, writable_until = time::now() - 1s;");
      for (const statement of [
        "CREATE fixture:blocked SET value = 2;",
        "UPDATE fixture:kept SET value = 3;",
        "DELETE fixture:kept;",
        "UPDATE workspace_write_state:current SET hosted = false;",
      ]) {
        await participant.query(statement).collect().catch(() => undefined);
      }
      expect(await participant.query("SELECT VALUE value FROM fixture;").collect()).toEqual([[1]]);
      await employee.query("UPDATE fixture:kept SET value = 5;").collect().catch(() => undefined);
      expect(await employee.query("SELECT VALUE value FROM fixture;").collect()).toEqual([[1]]);
      expect(await root.query("SELECT VALUE hosted FROM workspace_write_state:current;").collect()).toEqual([[true]]);
      await root.query("UPDATE workspace_write_state:current SET writable_until = time::now() + 1h;");
      await participant.query("UPDATE fixture:kept SET value = 4;");
      expect(await participant.query("SELECT VALUE value FROM fixture;").collect()).toEqual([[4]]);
      await employee.query("UPDATE fixture:kept SET value = 5;").collect();
      expect(await employee.query("SELECT VALUE value FROM fixture;").collect()).toEqual([[5]]);
      await employee.closeSession();
    } finally {
      await Promise.allSettled([participant.close(), root.close()]);
    }
  },
);

test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1").each(["旧资源身份定义", "身份正常但缺嵌入表"])(
  "092 后修复%s仍拦截同一 RECORD 会话的写入",
  async (scenario) => {
    const missingEmbedding = scenario === "身份正常但缺嵌入表";
    const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
    const namespace = `readonly_repair_${crypto.randomUUID().replaceAll("-", "")}`;
    const database = "ws_resource_repair";
    const root = new Surreal();
    const participant = new Surreal();
    try {
      await root.connect(url, { authentication: {
        username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
        password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
      } });
      await root.query(`DEFINE NAMESPACE ${namespace}; USE NS ${namespace};
        DEFINE DATABASE _system; DEFINE DATABASE ${database};`);
      await root.use({ namespace, database: "_system" });
      await root.query("CREATE workspace:repair SET db_name = $database, status = 'active';", { database });
      await root.use({ namespace, database });
      await root.query(`
        DEFINE TABLE user PERMISSIONS NONE;
        CREATE user:member SET is_admin = true;
        DEFINE ACCESS participant ON DATABASE TYPE RECORD SIGNIN (SELECT * FROM user:member)
          DURATION FOR SESSION 1h;
        CREATE schema_version:current SET version = 92;
      `);
      // 此夹具只安装 092 资源库修复涉及的表，不实例化完整模板。
      const scripts = (await loadTemplateScripts()).filter(script => script.version <= 103);
      const migrationDb = {
        use: root.use.bind(root),
        query: (sql: string, bindings?: Record<string, unknown>) => root.query(sql, bindings).collect(),
      };
      for (const version of missingEmbedding ? [8, 9, 22, 92] : [8, 9, 92]) {
        await root.query(await materializeWorkspaceMigrationSql(migrationDb, scripts.find(script => script.version === version)!));
      }
      await participant.connect(url, { namespace, database });
      await participant.signin({ namespace, database, access: "participant", variables: {} });
      await participant.query("CREATE research_session:kept SET query = 'original', resource_type = 'fixture', status = 'open';");
      expect(await participant.query("SELECT VALUE query FROM research_session;").collect()).toEqual([["original"]]);
      await root.query("UPDATE workspace_write_state:current SET hosted = true, writable_until = time::now() - 1s;");
      if (missingEmbedding) {
        await root.query("REMOVE TABLE resource_embedding; REMOVE TABLE workspace_embedding_profile;");
      }
      await migrateAllWorkspaces(migrationDb, { namespace, loadScripts: async () => scripts });
      await root.use({ namespace, database });

      const [identity] = await root.query<[{ fields: { created_by: string } }]>("INFO FOR TABLE research_session;").collect();
      expect(identity.fields.created_by).toContain("fn::current_user()");
      const [catalog] = await root.query<[{ tables: { name: string; permissions: Record<string, string> }[] }]>(
        "INFO FOR DB STRUCTURE;",
      ).collect();
      for (const table of ["research_session", "resource_item", "resource_embedding", "workspace_embedding_profile"]) {
        const permissions = catalog.tables.find(entry => entry.name === table)?.permissions;
        for (const action of ["create", "update", "delete"]) {
          expect(permissions?.[action]).toContain("fn::workspace_writes_allowed()");
        }
        expect(permissions?.select).not.toContain("fn::workspace_writes_allowed()");
      }
      await participant.query("UPDATE research_session:kept SET query = 'blocked';").collect().catch(() => undefined);
      await participant.query("DELETE research_session:kept;").collect().catch(() => undefined);
      expect(await participant.query("SELECT VALUE query FROM research_session;").collect()).toEqual([["original"]]);
      const createEmbedding = () => participant.query(`CREATE resource_embedding:fixture SET
        resource = resource_item:fixture, profile_key = "default", provider = "fixture", model = "fixture",
        dimensions = 1, profile_version = "v1", embedding_text_hash = "fixture", status = "pending";`).collect();
      if (missingEmbedding) {
        await createEmbedding().catch(() => undefined);
        expect(await participant.query("SELECT VALUE status FROM resource_embedding;").collect()).toEqual([[]]);
      }
      await root.query("UPDATE workspace_write_state:current SET writable_until = time::now() + 1h;");
      await participant.query("UPDATE research_session:kept SET query = 'resumed';");
      expect(await participant.query("SELECT VALUE query FROM research_session;").collect()).toEqual([["resumed"]]);
      if (missingEmbedding) {
        await createEmbedding();
        expect(await participant.query("SELECT VALUE status FROM resource_embedding;").collect()).toEqual([["pending"]]);
      }
    } finally {
      await Promise.allSettled([participant.close(), root.close()]);
    }
  },
);

localTest.each(["旧身份", "旧定义", "中间定义", "补齐嵌入表", "待核对定义"])(
  "当前资源库模板定义与恢复结果一致 (%s)",
  async (scenario) => {
    const root = new Surreal();
    const participant = new Surreal();
    const namespace = `resource_definition_${crypto.randomUUID().replaceAll("-", "")}`;
    const database = "ws_resource_definition";
    const scope = { namespace, database };
    const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
    const tables = ["research_session", "resource_item", "resource_embedding", "workspace_embedding_profile"];
    const keys = await generateKeyPair("ES256");
    const publicKey = await exportJWK(keys.publicKey);
    const jwks = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch: () => Response.json({ keys: [{ ...publicKey, kid: "fixture", alg: "ES256" }] }) });
    const issuer = `http://127.0.0.1:${jwks.port}`;
    const query = (sql: string, params?: Record<string, unknown>) => root.query(sql, params).collect();
    const normal = { use: root.use.bind(root), query };
    try {
      await root.connect(url, { authentication: {
        username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
        password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
      } });
      await query(`DEFINE NAMESPACE ${namespace};`);
      await root.use({ namespace, database: "_system" });
      await query("DEFINE TABLE workspace SCHEMALESS; CREATE workspace:fixture SET db_name = $database, status = 'active', quota_migration_state = 'cleanup_done';", { database });
      await root.use(scope);
      const scripts = await loadTemplateScripts({ oidcJwksUrl: `${issuer}/jwks` });
      for (const script of scripts) await query(await materializeWorkspaceMigrationSql(normal, script));
      const version = scripts.at(-1)!.version;
      await query(`UPSERT schema_version:current SET version = $version;
        UPSERT workspace_write_state:current SET hosted = false;
        CREATE user:member SET email = 'member@example.test', subject = 'member', kind = 'human', is_admin = false;`, { version });
      const options = { namespace, loadScripts: async () => scripts, holdFailures: false };
      async function snapshot() {
        await root.use(scope);
        const [catalog] = await root.query<[{ tables: Array<{ name: string; id?: number; permissions: Record<string, unknown> }> }]>("INFO FOR DB STRUCTURE;").collect();
        const definitions = catalog.tables.filter(table => tables.includes(table.name)).sort((a, b) => a.name.localeCompare(b.name))
          .map(({ id: _id, ...table }) => table);
        const info = await Promise.all(definitions.map(async ({ name }) => {
          const [{ migrations, ...definition }] = await root.query<[Record<string, unknown> & {
            fields: Record<string, string>; migrations: { generation: number; guaranteed: string[]; migrations: unknown[] };
          }]>(`INFO FOR TABLE ${name};`).collect();
          return { name, definition, migrations };
        }));
        return { definitions, info };
      }
      async function status() {
        await root.use({ namespace, database: "_system" });
        const [record] = await root.query<[{ last_migration_error?: string; last_migration_version?: number }]>("SELECT last_migration_error,last_migration_version FROM ONLY workspace:fixture;").collect();
        return record;
      }
      const expected = await snapshot();
      expect(expected.definitions).toHaveLength(4);
      expect(expected.definitions.every(table => Object.keys(table.permissions).length === 4)).toBeTrue();
      await expect(migrateAllWorkspaces(normal, { ...options, readinessOnly: true })).resolves.toEqual({ total: 1, migrated: [], held: [] });
      // Ordinary authorized synthetic member: a normal read/write must remain
      // available under the freshly installed and subsequently restored template.
      await participant.connect(url, { ...scope, reconnect: false });
      const token = await new SignJWT({ ns: namespace, db: database, ac: "participant", RL: ["Editor"], email: "member@example.test" })
        .setSubject("member").setIssuer(issuer).setExpirationTime("5m").setProtectedHeader({ alg: "ES256", kid: "fixture" }).sign(keys.privateKey);
      await participant.authenticate(token);
      await participant.query("CREATE research_session:kept SET query = 'original', resource_type = 'fixture', status = 'open';").collect();
      expect(await participant.query("SELECT VALUE query FROM research_session:kept;").collect()).toEqual([["original"]]);
      await root.use(scope);
      if (scenario === "旧身份") {
        await query("DEFINE FIELD OVERWRITE created_by ON TABLE research_session TYPE record<user> DEFAULT $auth;");
      } else if (scenario === "补齐嵌入表") {
        await query("REMOVE TABLE resource_embedding; REMOVE TABLE workspace_embedding_profile;");
      } else if (scenario === "待核对定义") {
        await query("ALTER TABLE resource_item PERMISSIONS NONE;");
      } else {
        // Recreate historical template metadata in this isolated fixture.
        const earlier = scripts.find(script => script.version === 22)!;
        const guarded = earlier.sql.replace(/^(\s*FOR (?:create|update|delete)(?:, (?:create|update|delete))* WHERE )(.+?)([,;])$/gm,
          "$1fn::workspace_writes_allowed() AND ($2)$3");
        await query(`BEGIN TRANSACTION;\n${guarded}\nCOMMIT TRANSACTION;`);
        if (scenario === "中间定义") {
          const alters = await buildWorkspaceRecordPermissionAlters(normal, new Set(tables));
          await query(`BEGIN TRANSACTION;\n${alters.join("\n")}\nCOMMIT TRANSACTION;`);
        }
      }
      const before = await snapshot();
      expect(before).not.toEqual(expected);
      await expect(migrateAllWorkspaces(normal, { ...options, readinessOnly: true })).rejects.toThrow();
      if (scenario === "待核对定义") {
        await expect(migrateAllWorkspaces(normal, options)).rejects.toThrow("workspace migration failed");
        expect(await snapshot()).toEqual(before);
        expect((await status()).last_migration_error).toContain("requires review");
        return;
      }
      let rejections = 0;
      let rejection = "";
      const rejecting = { use: normal.use, async query(sql: string, params?: Record<string, unknown>) {
        if (sql.startsWith("BEGIN TRANSACTION;") && sql.includes("resource library definition verification failed")) {
          rejections++;
          try { return await query(sql.replace(/COMMIT TRANSACTION;\s*$/, 'THROW "fixture completion rejected";\nCOMMIT TRANSACTION;'), params); }
          catch (error) { rejection = String(error); throw error; }
        }
        return query(sql, params);
      } };
      await expect(migrateAllWorkspaces(rejecting, options)).rejects.toThrow("workspace migration failed");
      expect(rejections).toBe(1);
      expect(rejection).toContain("fixture completion rejected");
      expect(await snapshot()).toEqual(before);
      expect((await status()).last_migration_error).toContain("fixture completion rejected");
      await expect(migrateAllWorkspaces(normal, { ...options, readinessOnly: true })).rejects.toThrow();
      await expect(migrateAllWorkspaces(normal, options)).resolves.toEqual({ total: 1, migrated: [], held: [] });
      const restored = await snapshot();
      expect(restored.definitions).toEqual(expected.definitions);
      expect(restored.info.map(({ name, definition }) => ({ name, definition })))
        .toEqual(expected.info.map(({ name, definition }) => ({ name, definition })));
      for (const entry of restored.info) {
        const original = expected.info.find(({ name }) => name === entry.name)!;
        if (scenario === "补齐嵌入表" && ["resource_embedding", "workspace_embedding_profile"].includes(entry.name)) {
          // Recreating a missing table uses a new engine metadata generation.
          // The actual fields, indexes, events and policies above must match;
          // no pending field migration or guarantee on an unknown field remains.
          expect(entry.migrations.generation).toBeGreaterThanOrEqual(original.migrations.generation);
          expect(entry.migrations.migrations).toEqual([]);
          expect(entry.migrations.guaranteed.every(field => Object.hasOwn(entry.definition.fields, field))).toBeTrue();
        } else {
          expect(entry.migrations).toEqual(original.migrations);
        }
      }
      expect(await status()).toEqual({ last_migration_version: version });
      await expect(migrateAllWorkspaces(normal, { ...options, readinessOnly: true })).resolves.toEqual({ total: 1, migrated: [], held: [] });
      // A healthy replay has no repair transaction, and the complete table
      // definitions (including fields and indexes) are unchanged.
      let replays = 0;
      const watching = { use: normal.use, async query(sql: string, params?: Record<string, unknown>) {
        if (sql.includes("resource library definition verification failed")) replays++;
        return query(sql, params);
      } };
      await migrateAllWorkspaces(watching, options);
      expect(replays).toBe(0);
      expect(await snapshot()).toEqual(restored);
      expect(await participant.query("SELECT VALUE query FROM research_session:kept;").collect()).toEqual([["original"]]);
      await participant.query("UPDATE research_session:kept SET query = 'resumed';").collect();
      expect(await participant.query("SELECT VALUE query FROM research_session:kept;").collect()).toEqual([["resumed"]]);
    } finally {
      await participant.close();
      try { await query(`REMOVE NAMESPACE IF EXISTS ${namespace};`); } finally { await root.close(); jwks.stop(true); }
    }
  }, 120_000,
);
