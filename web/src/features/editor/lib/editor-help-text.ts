import { editorZh } from "../../../lib/i18n/editor.zh";

/**
 * 编辑器能力边界提示文案（JJI-019 / JJI-020）。
 *
 * 公式与导出格式的事实说明集中在这里，界面各处引用同一份文案，
 * 避免「字段类型里没有公式」和「工具栏只有 CSV 导出」被当成缺陷。
 */

/** 当前没有公式字段：文本里的 = 开头内容按纯文本保存。 */
export const FORMULA_SUPPORT_TEXT = editorZh.formulaSupport;

/** 字段类型选择器旁的补充说明。 */
export const FIELD_TYPE_FORMULA_NOTE = editorZh.formulaFieldNote;

/** 导出格式边界：只支持 CSV。 */
export const EXPORT_FORMAT_TEXT = editorZh.exportFormat;

/** 导入格式边界：CSV 与 Excel 都可以导入。 */
export const IMPORT_FORMAT_TEXT = editorZh.importFormat;
