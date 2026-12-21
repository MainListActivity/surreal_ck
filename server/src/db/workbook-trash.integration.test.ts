import { expect, test } from "bun:test";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { RecordId } from "surrealdb";
import { materializeWorkspaceMigrationSql } from "./workspace-migration-execution";
import { ENTITY_TABLE_MEMBER_PERMISSIONS } from "@surreal-ck/shared/entity-table-permissions";

const localTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");

localTest("106 迁移兼容旧工作簿：多行存量完成字段回填，旧页面读写仍可用", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ck-workbook-trash-legacy-"));
  const fork = startMemorySurrealFork(process.env.SURREAL_BINARY ?? "surreal", {
    allowAll: true,
    storage: `rocksdb:${join(directory, "data")}`,
  });
  try {
    await fork.ready();
    const db = await fork.connect({ namespace: "main", database: "workbook_trash_legacy" });
    const query = (sql: string, params?: Record<string, unknown>) => db.query(sql, params).collect();
    const scripts = await loadTemplateScripts({ oidcJwksUrl: "https://issuer.example.test/jwks" });
    for (const migration of scripts.filter(({ version }) => version < 106)) {
      await query(await materializeWorkspaceMigrationSql({ query }, migration));
    }
    await query(`CREATE workbook:legacy_1 SET name = '旧一';
      CREATE workbook:legacy_2 SET name = '旧二';
      CREATE workbook:legacy_3 SET name = '旧三';`);
    const migration = scripts.find(({ version }) => version === 106);
    if (!migration) throw new Error("migration 106 missing");
    await query(await materializeWorkspaceMigrationSql({ query }, migration));
    const rows = (await query("SELECT id, lifecycle_revision, lifecycle FROM workbook ORDER BY id;"))[0] as Array<{
      lifecycle_revision?: number;
      lifecycle?: string;
    }>;
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.lifecycle_revision === 0 && row.lifecycle === "active")).toBe(true);
    // 旧页面只更新 name，不发送 lifecycle 字段，仍然可以正常写入。
    await query("UPDATE workbook:legacy_2 SET name = '旧二（改名）';");
    expect((await query("SELECT VALUE name FROM workbook:legacy_2;"))[0]).toEqual(["旧二（改名）"]);
  } finally {
    await fork.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

localTest("工作簿回收站在 fork 上阻止未归属运行、系统工作簿和直连写入，并可无损恢复", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ck-workbook-trash-"));
  const fork = startMemorySurrealFork(process.env.SURREAL_BINARY ?? "surreal", {
    allowAll: true,
    storage: `rocksdb:${join(directory, "data")}`,
  });
  try {
    await fork.ready();
    const db = await fork.connect({ namespace: "main", database: "workbook_trash" });
    const query = (sql: string, params?: Record<string, unknown>) => db.query(sql, params).collect();
    for (const migration of await loadTemplateScripts({ oidcJwksUrl: "https://issuer.example.test/jwks" })) {
      await query(await materializeWorkspaceMigrationSql({ query }, migration));
    }
    await query(`
      DEFINE TABLE ent_trash_fixture SCHEMALESS ${ENTITY_TABLE_MEMBER_PERMISSIONS};
      DEFINE EVENT OVERWRITE workbook_trash_write_guard ON TABLE ent_trash_fixture
        WHEN $event IN ["CREATE", "UPDATE", "DELETE"] THEN {
          LET $binding = SELECT VALUE workbook FROM sheet WHERE table_name = "ent_trash_fixture" LIMIT 1;
          IF array::len($binding) > 0 AND !fn::workbook_is_active($binding[0]) { THROW "workbook:trash-read-only"; };
        };
      CREATE user:owner SET email = 'owner@example.test', subject = 'owner', kind = 'human', is_admin = true;
      CREATE workbook:trash_fixture SET name = '可恢复工作簿';
      CREATE sheet:trash_fixture SET workbook = workbook:trash_fixture, label = '数据', table_name = 'ent_trash_fixture';
      CREATE ent_trash_fixture:row SET value = 'keep';
    `);

    const expectRejected = async (operation: () => Promise<unknown>, code: string) => {
      try { await operation(); throw new Error("expected rejection"); }
      catch (error) { if (!String(error).includes(code)) throw error; }
    };
    await query("ALTER TABLE workflow_run PERMISSIONS FULL; CREATE workflow_run:unknown SET kind = 'router', workflow_name = 'fixture', run_id = 'unknown', owner_user = user:owner, state = {}, status = 'running';");
    await expectRejected(() => query(`UPDATE workbook:trash_fixture SET lifecycle = 'trash', lifecycle_revision = 1,
      deleted_at = time::now(), deleted_by = user:owner, trash_expires_at = time::now() + 1d,
      trash_operation_id = 'op-1', trash_fingerprint = 'fp-1';`), "running-workflow");
    await query("UPDATE workflow_run SET status = 'done';");
    await query(`UPDATE workbook:trash_fixture SET lifecycle = 'trash', lifecycle_revision = 1,
      deleted_at = time::now(), deleted_by = user:owner, trash_expires_at = time::now() + 1d,
      trash_operation_id = 'op-1', trash_fingerprint = 'fp-1';`);
    await expectRejected(() => query("CREATE ent_trash_fixture:blocked SET value = 'nope';"), "trash-read-only");
    await expectRejected(() => query("DELETE workbook:trash_fixture;"), "delete-forbidden");
    expect(await query("SELECT VALUE id FROM workbook:trash_fixture;")).toEqual([[new RecordId("workbook", "trash_fixture")]]);

    await query(`UPDATE workbook:trash_fixture SET lifecycle = 'active', lifecycle_revision = 2,
      deleted_at = NONE, deleted_by = NONE, trash_expires_at = NONE,
      trash_operation_id = 'op-2', trash_fingerprint = 'fp-2';`);
    expect(await query("SELECT VALUE value FROM ent_trash_fixture:row;")).toEqual([["keep"]]);
    await query("CREATE ent_trash_fixture:restored SET value = 'ok';");

    await query("CREATE workbook:claims_reconciliation SET name = '系统';");
    await expectRejected(() => query(`UPDATE workbook:claims_reconciliation SET lifecycle = 'trash', lifecycle_revision = 1,
      deleted_at = time::now(), deleted_by = user:owner, trash_expires_at = time::now() + 1d,
      trash_operation_id = 'sys-1', trash_fingerprint = 'sys-fp';`), "system-workbook");

    // 进行中的名册会议按所属工作簿阻止移入回收站。
    await query(`CREATE workbook:claims_fixture SET name = '债权申报';
      REMOVE EVENT sheet_binding_guard ON TABLE sheet;
      CREATE sheet:claims_fixture SET workbook = workbook:claims_fixture, label = '名册', table_name = 'creditor_roster';
      CREATE creditor_roster:row SET subject_type = 'individual', name = '虚构债权人', identity_code = 'TEST-001';
      CREATE claim_access_token:active SET roster_id = creditor_roster:row, token_hash = 'hash-test-active', status = 'active';`);
    const tryTrash = () => query(`UPDATE workbook:claims_fixture SET lifecycle = 'trash', lifecycle_revision = 1,
      deleted_at = time::now(), deleted_by = user:owner, trash_expires_at = time::now() + 1d,
      trash_operation_id = 'edge-1', trash_fingerprint = 'edge-fp';`);
    // 只有生效链接，无会议。拒绝后 revision 不能推进。
    await expectRejected(tryTrash, "workbook:active-claim-link-blocks-trash");
    expect((await query("SELECT lifecycle, lifecycle_revision FROM workbook:claims_fixture;"))[0])
      .toEqual([{ lifecycle: "active", lifecycle_revision: 0 }]);
    await query("UPDATE claim_access_token:active SET status = 'revoked';");
    await tryTrash();
    expect((await query("SELECT VALUE lifecycle FROM workbook:claims_fixture;"))[0]).toEqual(["trash"]);

    // 会议单独使用另一工作簿，排除前一个用例的链接及生命周期干扰。
    await query(`CREATE workbook:meeting_fixture SET name = '会议';
      CREATE sheet:meeting_fixture SET workbook = workbook:meeting_fixture, label = '名册', table_name = 'ent_meeting_fixture';
      CREATE roster_meeting:open SET title = '进行中的会议', scheduled_at = time::now(), ends_at = time::now() + 2h,
      roster_sheet = sheet:meeting_fixture, display_field = 'name', admission = 'direct', created_by = 'owner';`);
    await expectRejected(() => query(`UPDATE workbook:meeting_fixture SET lifecycle = 'trash', lifecycle_revision = 1,
      deleted_at = time::now(), deleted_by = user:owner, trash_expires_at = time::now() + 1d,
      trash_operation_id = 'meeting-1', trash_fingerprint = 'meeting-fp';`), "workbook:open-meeting-blocks-trash");
    expect((await query("SELECT lifecycle, lifecycle_revision FROM workbook:meeting_fixture;"))[0])
      .toEqual([{ lifecycle: "active", lifecycle_revision: 0 }]);

    // 同一 revision 的并发操作只有一个可以提交，第二个因围栏条件失败。
    await query("UPDATE roster_meeting:open SET status = 'closed';");
    // 普通线上会议按自己的 expires_at 判断。已过期的未知归属会议不应永久阻止回收站。
    await query(`CREATE workbook:expired_room_fixture SET name = '已过期会议工作簿';
      CREATE meeting_v2_room:expired SET revision = 1, state = {}, expires_at = time::now() - 1h;`);
    await query(`UPDATE workbook:expired_room_fixture SET lifecycle = 'trash', lifecycle_revision = 1,
      deleted_at = time::now(), deleted_by = user:owner, trash_expires_at = time::now() + 1d,
      trash_operation_id = 'expired-room', trash_fingerprint = 'expired-room';`);
    expect((await query("SELECT VALUE lifecycle FROM workbook:expired_room_fixture;"))[0]).toEqual(["trash"]);
    const concurrentUpdate = `UPDATE workbook:meeting_fixture SET lifecycle = 'trash', lifecycle_revision = 1,
      deleted_at = time::now(), deleted_by = user:owner, trash_expires_at = time::now() + 1d,
      trash_operation_id = 'concurrent', trash_fingerprint = 'concurrent';`;
    const [first, second] = await Promise.allSettled([query(concurrentUpdate), query(concurrentUpdate)]);
    expect((await query("SELECT VALUE lifecycle FROM workbook:meeting_fixture;"))[0]).toEqual(["trash"]);
    expect([first.status, second.status].filter((status) => status === 'fulfilled')).toHaveLength(1);
  } finally {
    await fork.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
