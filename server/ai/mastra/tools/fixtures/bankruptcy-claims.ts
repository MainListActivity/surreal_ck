/**
 * 破产债权台账样例夹具（JJI-011 / JJI-010）。
 *
 * 与 `shared/sql/template-packs/bankruptcy-claims.surql` 的「债权申报」样例记录一一对应：
 * 12 条申报、5 类审查状态（待审查 5 / 审查中 2 / 已审定 3 / 部分审定 1 / 不予审定 1），
 * 申报金额合计 7,481,000 元。
 *
 * 生产缺陷复现点：默认 10 条的采样会漏掉「不予审定」（360,000）与「部分审定」（620,000），
 * 合计少算 980,000 元——正是报告里的「少算 98 万元」。
 */

/** 债权人样例（对应模板的 creditors 数据表）。 */
export const BANKRUPTCY_CREDITORS = [
  { id: "ent_claims_creditors:huachen", creditor_name: "华辰建设有限公司", identity_type: "统一社会信用代码" },
  { id: "ent_claims_creditors:yuanhang", creditor_name: "远航供应链有限公司", identity_type: "统一社会信用代码" },
  { id: "ent_claims_creditors:li", creditor_name: "李某", identity_type: "身份证" },
  { id: "ent_claims_creditors:hengtai", creditor_name: "恒泰设备制造有限公司", identity_type: "统一社会信用代码" },
  { id: "ent_claims_creditors:tax", creditor_name: "江州市税务局", identity_type: "统一社会信用代码" },
  { id: "ent_claims_creditors:shengda", creditor_name: "盛达企业咨询中心", identity_type: "统一社会信用代码" },
] as const;

/** 债权申报样例：12 条、5 类审查状态、申报金额合计 7,481,000 元。 */
export const BANKRUPTCY_CLAIMS: Array<{
  id: string;
  creditor: string;
  declared_amount: number;
  interest_amount?: number;
  claim_nature: string;
  declared_date: string;
  review_status: string;
  reviewed_amount?: number;
}> = [
  {
    id: "ent_claims:c01",
    creditor: "ent_claims_creditors:huachen",
    declared_amount: 2800000,
    interest_amount: 120000,
    claim_nature: "有财产担保债权",
    declared_date: "2026-06-02T00:00:00.000Z",
    review_status: "待审查",
  },
  {
    id: "ent_claims:c02",
    creditor: "ent_claims_creditors:huachen",
    declared_amount: 350000,
    interest_amount: 12000,
    claim_nature: "有财产担保债权",
    declared_date: "2026-06-03T00:00:00.000Z",
    review_status: "待审查",
  },
  {
    id: "ent_claims:c03",
    creditor: "ent_claims_creditors:yuanhang",
    declared_amount: 1200000,
    interest_amount: 36000,
    claim_nature: "普通债权",
    declared_date: "2026-06-08T00:00:00.000Z",
    review_status: "已审定",
    reviewed_amount: 900000,
  },
  {
    id: "ent_claims:c04",
    creditor: "ent_claims_creditors:yuanhang",
    declared_amount: 180000,
    claim_nature: "普通债权",
    declared_date: "2026-06-09T00:00:00.000Z",
    review_status: "审查中",
  },
  {
    id: "ent_claims:c05",
    creditor: "ent_claims_creditors:li",
    declared_amount: 480000,
    claim_nature: "劳动债权",
    declared_date: "2026-06-15T00:00:00.000Z",
    review_status: "审查中",
  },
  {
    id: "ent_claims:c06",
    creditor: "ent_claims_creditors:hengtai",
    declared_amount: 950000,
    interest_amount: 45000,
    claim_nature: "普通债权",
    declared_date: "2026-06-18T00:00:00.000Z",
    review_status: "已审定",
    reviewed_amount: 950000,
  },
  {
    id: "ent_claims:c07",
    creditor: "ent_claims_creditors:tax",
    declared_amount: 620000,
    claim_nature: "税款债权",
    declared_date: "2026-06-20T00:00:00.000Z",
    review_status: "部分审定",
    reviewed_amount: 585000,
  },
  {
    id: "ent_claims:c08",
    creditor: "ent_claims_creditors:shengda",
    declared_amount: 360000,
    claim_nature: "普通债权",
    declared_date: "2026-06-25T00:00:00.000Z",
    review_status: "不予审定",
  },
  {
    id: "ent_claims:c09",
    creditor: "ent_claims_creditors:li",
    declared_amount: 95000,
    claim_nature: "劳动债权",
    declared_date: "2026-06-26T00:00:00.000Z",
    review_status: "待审查",
  },
  {
    id: "ent_claims:c10",
    creditor: "ent_claims_creditors:huachen",
    declared_amount: 220000,
    interest_amount: 8500,
    claim_nature: "普通债权",
    declared_date: "2026-06-28T00:00:00.000Z",
    review_status: "待审查",
  },
  {
    id: "ent_claims:c11",
    creditor: "ent_claims_creditors:hengtai",
    declared_amount: 150000,
    claim_nature: "普通债权",
    declared_date: "2026-06-29T00:00:00.000Z",
    review_status: "已审定",
    reviewed_amount: 150000,
  },
  {
    id: "ent_claims:c12",
    creditor: "ent_claims_creditors:yuanhang",
    declared_amount: 76000,
    claim_nature: "普通债权",
    declared_date: "2026-06-30T00:00:00.000Z",
    review_status: "待审查",
  },
];

/** 申报金额合计：7,481,000 元。 */
export const TOTAL_DECLARED_AMOUNT = 7481000;

/** 按审查状态的分组期望（记录数 + 申报金额合计）。 */
export const EXPECTED_REVIEW_STATUS_GROUPS: Array<{ key: string; records: number; declared_amount: number }> = [
  { key: "待审查", records: 5, declared_amount: 3541000 },
  { key: "审查中", records: 2, declared_amount: 660000 },
  { key: "已审定", records: 3, declared_amount: 2300000 },
  { key: "部分审定", records: 1, declared_amount: 620000 },
  { key: "不予审定", records: 1, declared_amount: 360000 },
];

/** 债权申报表的列定义（stored 蛇形键，与 sheet.column_defs 一致）。 */
export const BANKRUPTCY_CLAIM_COLUMNS = [
  { key: "creditor", label: "债权人", field_type: "reference", reference_table: "ent_claims_creditors", reference_display_key: "creditor_name" },
  { key: "declared_amount", label: "申报金额", field_type: "decimal" },
  { key: "interest_amount", label: "利息", field_type: "decimal" },
  { key: "claim_nature", label: "债权性质", field_type: "single_select" },
  { key: "declared_date", label: "申报日期", field_type: "date" },
  { key: "evidence_note", label: "证据材料说明", field_type: "text" },
  { key: "review_status", label: "审查状态", field_type: "single_select" },
  { key: "reviewed_amount", label: "审定金额", field_type: "decimal" },
  { key: "review_opinion", label: "审查意见", field_type: "text" },
] as const;

/** 债权人表的列定义（stored 蛇形键）。 */
export const BANKRUPTCY_CREDITOR_COLUMNS = [
  { key: "creditor_name", label: "债权人名称", field_type: "text" },
  { key: "identity_type", label: "证件类型", field_type: "text" },
  { key: "identity_number", label: "证件号码", field_type: "text" },
] as const;
