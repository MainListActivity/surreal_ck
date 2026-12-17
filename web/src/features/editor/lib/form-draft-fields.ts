/** 草稿可见性只取决于内容。字段编排仅决定回填时要补入哪些列。 */
export function formDraftFields(values: Record<string, unknown>, available: readonly { key: string }[]) {
  const keys = Object.keys(values).filter((key) => {
    const value = values[key];
    return value != null && value !== "" && !(Array.isArray(value) && !value.length);
  });
  const candidates = new Set(available.map((column) => column.key));
  return { keys, add: keys.filter((key) => candidates.has(key)) };
}
