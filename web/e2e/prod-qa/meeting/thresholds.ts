// 只接受整数采样，不允许填路径/自由文本。不记录原始输入或设备/客户标识。
export function withinMaximums(csv: string, expectedCount: number, limit: number): boolean {
  if (csv.length > 256) return false;
  const cells = csv.split(",");
  return cells.length === expectedCount && cells.every(cell => /^(0|[1-9]\d{0,8})$/.test(cell) && Number(cell) <= limit);
}
