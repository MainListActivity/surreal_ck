export const DEFAULT_SYNTH_WORKBOOK_NAME = "Untitled workbook";

export function resolveSynthWorkbookName(raw?: string): string {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_SYNTH_WORKBOOK_NAME;
}

export function matchExactWorkbookIndex(
  names: readonly string[],
  targetName: string,
): number {
  const matches: number[] = [];
  for (let i = 0; i < names.length; i += 1) {
    if (names[i]?.trim() === targetName) {
      matches.push(i);
    }
  }
  if (matches.length === 0) {
    const visible = names.length > 0 ? names.map((name) => name.trim() || "(empty)").join(", ") : "(none)";
    throw new Error(
      `SYNTH_WORKBOOK_NOT_FOUND: 未在当前工作区找到固定巡检工作簿「${targetName}」；可见工作簿：[${visible}]`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `SYNTH_WORKBOOK_AMBIGUOUS: 当前工作区存在 ${matches.length} 个同名固定巡检工作簿「${targetName}」，拒绝盲选`,
    );
  }
  return matches[0]!;
}
