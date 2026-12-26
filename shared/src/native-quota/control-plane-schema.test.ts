import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { PLATFORM_OPERATOR_CAPABILITIES } from "./control-plane";

const migrationsDirectoryUrl = new URL("../../sql/system/", import.meta.url);

const quotaTables = [
  "billing_account",
  "billing_account_member",
  "quota_plan",
  "quota_plan_revision",
  "quota_subscription",
  "quota_subscription_item",
  "quota_override_revision",
  "workspace_quota_override",
  "resource_entitlement",
  "quota_policy_projection",
  "entitlement_operation",
  "quota_materialization_operation",
  "quota_materialization_attempt",
  "workspace_quota_runtime",
  "quota_sweep_cursor",
  "provider_event_inbox",
  "provider_event_state",
  "platform_operator",
  "platform_operator_capability",
  "platform_operator_temporary_grant",
  "platform_operator_temporary_grant_request",
  "quota_operator_intent",
  "quota_operator_intent_state",
  "quota_audit_event",
  "quota_alert_state",
  "quota_notification_outbox",
  "quota_notification_delivery",
  "quota_migration_run",
  "quota_migration_inventory",
  "quota_migration_assignment",
  "quota_migration_workspace_operation",
  "quota_migration_cohort",
  "quota_migration_signal",
] as const;

const immutableTables = [
  "quota_plan_revision",
  "quota_override_revision",
  "resource_entitlement",
  "quota_policy_projection",
  "entitlement_operation",
  "quota_materialization_attempt",
  "provider_event_inbox",
  "quota_operator_intent",
  "quota_audit_event",
  "quota_notification_outbox",
  "quota_migration_inventory",
  "quota_migration_assignment",
  "quota_migration_signal",
  "test_subject_purge_audit",
] as const;

function tableDefinition(sql: string, table: string): string {
  const match = sql.match(
    new RegExp(`DEFINE TABLE IF NOT EXISTS ${table}\\b[\\s\\S]*?;`, "u"),
  );
  if (!match) throw new Error(`missing table definition: ${table}`);
  return match[0];
}

describe("_system native quota control-plane schema", () => {
  test("system migrations are continuous through the quota control plane", async () => {
    const entries = await readdir(migrationsDirectoryUrl);
    const versions = entries
      .filter((entry) => /^\d{3}-.+\.surql$/u.test(entry))
      .map((entry) => Number(entry.slice(0, 3)))
      .sort((left, right) => left - right);

    const expected = [
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
      22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42,
      // 043：远端窗口契约（magpie-window/v2）在本分支新增；041=funnel.read、
      // 042=B 档采样包络已由 main 提供。
      43,
      // 044：免费额度依据与 v3 窗口停止（magpie-window/v3）在本分支新增，只新增结构。
      44,
      // 045：能力白名单追加 internal-ai.endpoint-probe（受控目录认证探针），只放宽 schema、不授予能力。
      45,
      // 046：探针临时授权表（单主体、到期闭锁），只新增结构，不改写永久能力行。
      46,
      // 047：探针临时授权持久幂等请求表，只新增结构；与 046 同一事务写入。
      47,
      // 048：远程测试主体表与 workspace 到期标记、能力白名单追加 test.manage。
      48,
      // 049：能力白名单追加 test.provision（测试物料自助），只放宽 schema。
      49,
      // 050：测试标记 workspace 名下不可变控制面行放行 DELETE（UPDATE 仍禁），
      // 修复 test_kit_purge/到期清理删库后抛 internal error；真实 workspace 行不变。
      50,
      // 051：持久保留测试开通失败的清理归属与 IdP 撤销凭证。
      51,
      // 052：绑定产品指派幂等键与原订阅项。
      52,
      // 053：记录 Paddle 通知与支付、订阅状态。
      53,
      // 054–055：托管工作区留存及隐私请求登记。
      54, 55,
      // 056：Paddle 沙箱订阅认领和资源配额投影。
      56,
      // 057：Paddle 账单国家回填队列。
      57,
      // 058：工作区自助认领、一次性年付与成员席位。
      58,
      // 059：隐私请求、托管留存、Paddle 认领的运营授权与审计。
      59,
      // 060：交付订单，须在 059 之后合入。
      60,
      // 061：私有云许可证续费绑定、签发和 CNY 提醒。
      61,
      // 062：正式 Paddle 首次开通校验和自动授予记录。
      62,
      // 063：客户确认的维护窗口与升级租约。
      63,

      64,
      65, 66,
      // 067：已付款的待认领来源按订阅或交易登记公司提醒。
      67,
      // 068：D37 正式试用修订 pro_trial_r2 切换至 trial_v3。
      68, 69, 70, 71, 72,
      // 073：开通补偿审计保留 slug 与物理库名，便于清理后只读核验。
      73,
      // 074：CSP Report-Only 违规的隐私保护聚合，支撑 enforce 前评估。
      74,
      // 075：方案与内容集合可选英文显示名。
      75,
      76,
      // 077：ops_invitation 试用就绪标记（test-kit 零工作区有资格主体）。
      77,
      // 078：test_subject/workspace purge 认领栅栏（续期与 TTL 清理互斥）。
      78,
      // 079：test_subject purge_in_progress 持久标记（手动 purge 与续期互斥，
      // 老板终裁零破坏 TTL）；078 租约字段随自动清理裁撤一并 REMOVE。
      79,
      80,
      81,
      82,
      83, // 退出申请登记，不改变工作区和附件生命周期。
      84, // 成员邀请索引保留 IdP 用户 id，供撤销未激活邀请。
      // 085：试用工作区自服务升级修复——manual+active 试用模板可被付费替换；
      // 纯 DEFINE FUNCTION OVERWRITE，无表结构变化。
      85,
      // 086：期末取消标记投影修复（cancel_at_period_end/cancel_at 写入），
      // 纯 DEFINE FUNCTION OVERWRITE。
      86,
      // 087：手动 purge 持久步骤与失败码，供告警和人工续跑定位。
      87,
      // 088：保留 IdP 用户的 purge 例外不可变审计。
      88,
      // 089：Paddle webhook 可靠收件箱的租约/重试处理状态。
      89,
      90, // 新工作区备用库及空池告警。
      91, // test-kit 新开户期限与仅 root 可操作的到期认领。
      92, // 选库回执及成员代际，私有的附加结构。
      93, // 配额与模板写入互斥。
      94, // purge 物理库清单与续跑认领。
      95, // Paddle 沙盒订阅变更的一次性提交回执。
      96, // Paddle 沙盒期末降档/减席的应用侧 pending 计划。
      97, // Paddle 期末变更的提前 webhook 权益延迟投影。
      98, // 仅预建缺失的配额 worker 心跳与巡检游标。
      99, // 沙盒即时扣款后台核对和告警认领收据。
      100, // 试用到期只读。
      101, // 付款事件按订阅和关联交易隔离领取。
      102, // 工作区固定结账交易及并存订阅告警。
      103, // 付款返回后单笔主动补录的耐久请求。
      104, // 退款／拒付撤权后仍续费的耐久巡检状态。
      105, // 名册会议开始与收尾回执。
      106, // 名册表决到期续投的快照摘要与入场登记。
      107, // 表决快照巡检已发出的告警。
      108, // 到期时单独保留的计票依据。
      109, // 单个工作区升级失败时的暂停标记。
      110, // 已归档测试工作区的物化尝试随库清理。
      111, // 测试主体成员清理清单及已核对的收尾回执。
    ];
    expect(versions).toEqual(expected);
  });

  test("every quota control-plane table is root-only", async () => {
    const sql = await Promise.all(
      [4, 5, 6, 11, 13, 46, 47, 88, 89, 91, 92, 93, 101, 102].map(async (version) => {
        const entries = await readdir(migrationsDirectoryUrl);
        const name = entries.find((entry) => entry.startsWith(`${String(version).padStart(3, "0")}-`));
        if (!name) throw new Error(`missing migration ${version}`);
        return await readFile(new URL(name, migrationsDirectoryUrl), "utf8");
      }),
    ).then((parts) => parts.join("\n"));

    for (const table of [...quotaTables, "test_subject_purge_audit", "billing_event_state", "test_kit_expiry_day", "workspace_selection_receipt", "workspace_selection_membership_epoch", "provisioning_write_gate",
      "paddle_checkout_slot", "paddle_checkout_attempt", "paddle_duplicate_subscription_alert"] as const) {
      expect(tableDefinition(sql, table)).toMatch(/\bPERMISSIONS\s+NONE\b/u);
    }
  });

  test("platform operator capability whitelist matches the TypeScript union (funnel.read included)", async () => {
    const entries = await readdir(migrationsDirectoryUrl);
    // 白名单由多条迁移逐次 OVERWRITE；生效值取编号最大的那一条。
    const capabilityMigrations = entries
      .filter((entry) => /^\d{3}-.+\.surql$/u.test(entry))
      .sort()
      .reverse();
    let sql: string | null = null;
    for (const entry of capabilityMigrations) {
      const content = await readFile(new URL(entry, migrationsDirectoryUrl), "utf8");
      if (content.includes("DEFINE FIELD OVERWRITE capability ON TABLE platform_operator_capability")) {
        sql = content;
        break;
      }
    }
    if (sql === null) throw new Error("no capability whitelist migration found");
    const match = sql.match(
      /DEFINE FIELD OVERWRITE capability ON TABLE platform_operator_capability[\s\S]*?ASSERT \$value INSIDE \[([\s\S]*?)\];/u,
    );
    if (!match) throw new Error("capability whitelist assertion not parsed");
    const whitelist = [...match[1]!.matchAll(/"([^"]+)"/gu)].map((item) => item[1]);

    // 两侧必须逐项一致：TS 联合新增能力时，SQL 白名单必须同步放宽，否则 seed 授权会在
    // _system schema 处被拒（2026-10-30 run 41069265054 的启动失败根因）。
    expect(whitelist).toEqual([...PLATFORM_OPERATOR_CAPABILITIES]);
    expect(whitelist).toContain("funnel.read");
    expect(whitelist).toContain("rollout.manage");
  });

  test("revision and audit records are append-only", async () => {
    const sql = await Promise.all([
      readFile(new URL("004-quota-commercial-authority.surql", migrationsDirectoryUrl), "utf8"),
      readFile(new URL("005-quota-entitlement-reconciliation.surql", migrationsDirectoryUrl), "utf8"),
      readFile(new URL("006-quota-operations-observability.surql", migrationsDirectoryUrl), "utf8"),
      readFile(new URL("013-legacy-quota-migration-conductor.surql", migrationsDirectoryUrl), "utf8"),
      readFile(new URL("088-test-subject-purge-audit.surql", migrationsDirectoryUrl), "utf8"),
    ]).then((parts) => parts.join("\n"));

    for (const table of immutableTables) {
      expect(sql).toContain(`DEFINE EVENT IF NOT EXISTS ${table}_immutable ON TABLE ${table}`);
      expect(sql).toMatch(
        new RegExp(
          `DEFINE EVENT IF NOT EXISTS ${table}_immutable ON TABLE ${table}[\\s\\S]*?\\$event = "UPDATE"[\\s\\S]*?\\$event = "DELETE"`,
          "u",
        ),
      );
    }
  });

  test("subscription, override, provider and operation uniqueness is encoded in indexes", async () => {
    const sql = await Promise.all([
      readFile(new URL("004-quota-commercial-authority.surql", migrationsDirectoryUrl), "utf8"),
      readFile(new URL("005-quota-entitlement-reconciliation.surql", migrationsDirectoryUrl), "utf8"),
      readFile(new URL("006-quota-operations-observability.surql", migrationsDirectoryUrl), "utf8"),
    ]).then((parts) => parts.join("\n"));

    expect(sql).toMatch(
      /quota_subscription_item_active_workspace_unique[\s\S]*?COLUMNS active_workspace\s+UNIQUE/u,
    );
    expect(sql).toMatch(
      /workspace_quota_override_workspace_unique[\s\S]*?COLUMNS workspace\s+UNIQUE/u,
    );
    expect(sql).toMatch(
      /quota_plan_revision_unique[\s\S]*?COLUMNS plan, revision\s+UNIQUE/u,
    );
    expect(sql).toMatch(
      /provider_event_inbox_unique[\s\S]*?COLUMNS provider, event_id\s+UNIQUE/u,
    );
    expect(sql).toMatch(
      /entitlement_operation_idempotency_unique[\s\S]*?COLUMNS idempotency_key\s+UNIQUE/u,
    );
    expect(sql).toMatch(
      /quota_operator_intent_request_unique[\s\S]*?COLUMNS request_id\s+UNIQUE/u,
    );
    const lifecycleSql = await readFile(
      new URL("011-quota-lifecycle-intent-processing.surql", migrationsDirectoryUrl),
      "utf8",
    );
    expect(lifecycleSql).toMatch(
      /quota_subscription_item_scheduled_workspace_unique[\s\S]*?COLUMNS scheduled_workspace UNIQUE/u,
    );
    expect(lifecycleSql).toMatch(
      /quota_operator_intent_state_intent_unique[\s\S]*?COLUMNS intent UNIQUE/u,
    );
    const migrationSql = await readFile(
      new URL("013-legacy-quota-migration-conductor.surql", migrationsDirectoryUrl),
      "utf8",
    );
    expect(migrationSql).toMatch(
      /quota_migration_assignment_workspace_unique[\s\S]*?COLUMNS run, workspace UNIQUE/u,
    );
    expect(migrationSql).toMatch(
      /quota_migration_workspace_operation_unique[\s\S]*?COLUMNS run, workspace UNIQUE/u,
    );
  });

  test("exact and regex selectors remain typed wildcard fields", async () => {
    const commercialSql = await readFile(
      new URL("004-quota-commercial-authority.surql", migrationsDirectoryUrl),
      "utf8",
    );
    const reconciliationSql = await readFile(
      new URL("005-quota-entitlement-reconciliation.surql", migrationsDirectoryUrl),
      "utf8",
    );
    const projectionUpgradeSql = await readFile(
      new URL("007-quota-projection-rule-labels.surql", migrationsDirectoryUrl),
      "utf8",
    );
    const recoverySql = await readFile(
      new URL("008-quota-reconciliation-recovery.surql", migrationsDirectoryUrl),
      "utf8",
    );

    expect(commercialSql).toContain("rules.*.selector.kind ON TABLE quota_plan_revision");
    expect(commercialSql).toContain("patches.*.selector.kind ON TABLE quota_override_revision");
    expect(reconciliationSql).toContain("rules.*.selector.kind ON TABLE resource_entitlement");
    expect(reconciliationSql).toContain("rules.*.selector.kind ON TABLE quota_policy_projection");
    expect(projectionUpgradeSql).toContain(
      "rules.*.selector.pattern ON TABLE quota_policy_projection",
    );
    expect(projectionUpgradeSql).toContain(
      "rules.*.selector.table ON TABLE quota_policy_projection",
    );
    expect(projectionUpgradeSql).toContain(
      "REMOVE FIELD IF EXISTS rules.*.selector.value ON TABLE quota_policy_projection",
    );
    expect(projectionUpgradeSql).toContain(
      "REMOVE FIELD IF EXISTS rules.*.rule_key ON TABLE quota_policy_projection",
    );
    expect(commercialSql).toContain('$value INSIDE ["exact", "regex"]');
    expect(recoverySql).toContain(
      'ASSERT $value INSIDE ["normal", "drift_reapply"]',
    );
    expect(recoverySql).toContain(
      "next_attempt_at ON TABLE quota_sweep_cursor",
    );
  });

  test("operator authority and causation are independent from workspace administration", async () => {
    const reconciliationSql = await readFile(
      new URL("005-quota-entitlement-reconciliation.surql", migrationsDirectoryUrl),
      "utf8",
    );
    const operationsSql = await readFile(
      new URL("006-quota-operations-observability.surql", migrationsDirectoryUrl),
      "utf8",
    );

    expect(operationsSql).toContain("DEFINE TABLE IF NOT EXISTS platform_operator ");
    expect(operationsSql).toContain("DEFINE TABLE IF NOT EXISTS platform_operator_capability ");
    expect(operationsSql).not.toContain("record<system_admin>");
    expect(operationsSql).not.toContain("record<workspace_member>");
    expect(reconciliationSql).toContain(
      "DEFINE FIELD IF NOT EXISTS causation_id ON TABLE entitlement_operation",
    );
    expect(reconciliationSql).toContain(
      "DEFINE FIELD IF NOT EXISTS causation_id ON TABLE quota_materialization_attempt",
    );
    expect(operationsSql).toContain(
      "DEFINE FIELD IF NOT EXISTS causation_id ON TABLE quota_audit_event",
    );
  });
});
