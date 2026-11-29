/** 仅允许可直接写入 SurrealQL 的普通标识符。 */
export function isSafeIdentifier(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}
