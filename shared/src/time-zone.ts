/** 只使用 Intl 识别的规范时区，不能把未经检查的请求头放入文书。 */
export function displayTimeZone(zone: string | undefined): string | undefined {
  if (!zone || zone.length > 80) return undefined;
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}
