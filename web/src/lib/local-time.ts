const pad = (value: number) => String(value).padStart(2, "0");

export function localMinute(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// datetime-local 没有偏移。拒绝夏令时跳过的本地时刻，避免自动顺延一小时。
export function localInputDate(value: string): Date {
  const date = new Date(value);
  return value && localMinute(date) === value ? date : new Date(NaN);
}

export function localTimestamp(value: string | Date | null | undefined): string {
  if (!value) return "—";
  const date = typeof value === "string" ? new Date(value) : value;
  if (!Number.isFinite(date.valueOf())) return "—";
  const offset = -date.getTimezoneOffset();
  const minutes = Math.abs(offset);
  const zone = `UTC${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
  return localMinute(date).replace("T", " ") + ":" + pad(date.getSeconds()) + " " + zone;
}
