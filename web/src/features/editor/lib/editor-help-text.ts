/**
 * 编辑器能力边界提示文案（JJI-019 / JJI-020）。
 *
 * 公式与导出格式的事实说明集中在这里，界面各处引用同一份文案，
 * 避免「字段类型里没有公式」和「工具栏只有 CSV 导出」被当成缺陷。
 */

/** 当前没有公式字段：文本里的 = 开头内容按纯文本保存。 */
export const FORMULA_SUPPORT_TEXT =
  "当前版本没有公式字段：文本字段中以 = 开头的内容（例如 =1+2）会按纯文本保存，不会被计算。";

/** 字段类型选择器旁的补充说明。 */
export const FIELD_TYPE_FORMULA_NOTE =
  "字段类型暂不支持公式；需要计算结果时，请用数字 / 金额字段直接填写数值，或借助外部计算后再录入。";

/** 导出格式边界：只支持 CSV。 */
export const EXPORT_FORMAT_TEXT =
  "导出仅支持 CSV：每张智能表导出一个 .csv 文件（UTF-8 BOM），暂不提供 XLSX 导出。";

/** 导入格式边界：CSV 与 Excel 都可以导入。 */
export const IMPORT_FORMAT_TEXT =
  "导入支持 CSV 与 Excel（.xls / .xlsx）；导出只有 CSV，两者不是同一套格式。";
