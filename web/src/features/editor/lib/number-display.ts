const formatter = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });

/**
 * 表格里数字 / 小数单元格的展示文本：加千分位，便于核对金额量级。
 * 只改展示，编辑器里仍是原始值；无法解析成有限数字时原样返回。
 */
export function formatGridNumber(raw: unknown): string {
  const text = typeof raw === "number" || typeof raw === "bigint" ? String(raw) : String(raw ?? "").trim();
  if (!/^-?\d+(?:\.\d+)?$/u.test(text)) return text;
  const value = Number(text);
  if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) return text;
  return formatter.format(value);
}
