import { editorZh } from "../../../lib/i18n/editor.zh";

/**
 * 编辑器能力边界提示文案（JJI-019 / JJI-020）。
 *
 * 公式与导出格式的说明集中在这里，界面各处引用同一份文案。
 */

/** 公式可引用的字段标识提示。 */
export const FORMULA_SUPPORT_TEXT = editorZh.formulaSupport;

/** 表达式语法及计算结果提示。 */
export const FIELD_TYPE_FORMULA_NOTE = editorZh.formulaFieldNote;

/** 导出格式边界：只支持 CSV。 */
export const EXPORT_FORMAT_TEXT = editorZh.exportFormat;

/** 导入格式边界：CSV 与 Excel 都可以导入。 */
export const IMPORT_FORMAT_TEXT = editorZh.importFormat;
