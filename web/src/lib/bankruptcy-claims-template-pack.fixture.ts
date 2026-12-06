import { loadTemplatePackScripts } from "@surreal-ck/shared/template-packs";
import type { Surreal } from "surrealdb";

// 内存库沿用迁移 020 的守卫，占位套餐的字段上限小于债权模板。
export async function allowBankruptcyClaimsFixtureSize(db: Surreal): Promise<void> {
  await db.query(`
    UPDATE resource_quota_plan:plus SET
      max_sheets = 10,
      max_fields_per_sheet = 40,
      max_records_per_sheet = 10000;
  `).collect();
}

export async function installBankruptcyClaimsTemplate(db: Surreal) {
  const [pack] = await loadTemplatePackScripts({ selectedPacks: ["bankruptcy-claims"] });
  if (!pack) throw new Error("缺少破产债权模板包夹具");
  await db.query(pack.sql).collect();
  return pack;
}
