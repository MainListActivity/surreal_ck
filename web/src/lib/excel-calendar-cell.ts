import type * as XLSX from "xlsx";

type DateSerial = { y: number; m: number; d: number; H: number; M: number; S: number; u: number };
type ExcelModule = typeof XLSX;

/** Convert the numeric Excel serial directly, not via a timezone-dependent JS Date.
 * Excel has no timezone; explicit time formats retain even a midnight time component.
 * Preserve hidden non-midnight time as well rather than dropping stored information.
 */
export function excelCalendarCell(
  xlsx: ExcelModule,
  cell: XLSX.CellObject | undefined,
  date1904: boolean,
): string | undefined {
  if (cell?.t !== "n" || typeof cell.v !== "number" || typeof cell.z !== "string"
    || !xlsx.SSF.is_date(cell.z)) return undefined;
  const parts = xlsx.SSF.parse_date_code(cell.v, { date1904 }) as DateSerial | null;
  if (!parts) return String(cell.v);
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = `${String(parts.y).padStart(4, "0")}-${pad(parts.m)}-${pad(parts.d)}`;
  const format = cell.z.replace(/"[^"]*"|\\.|_.|\*./gu, "")
    .replace(/\[(?![hms]+\])[^\]]*\]/giu, "");
  const fraction = Math.min(999, Math.round(parts.u * 1000));
  const hasTime = /[hs]|am\/pm|a\/p|\[[hms]+\]/iu.test(format)
    || parts.H !== 0 || parts.M !== 0 || parts.S !== 0 || fraction !== 0;
  if (!hasTime) return day;
  const time = `${pad(parts.H)}:${pad(parts.M)}:${pad(parts.S)}`;
  return `${day}T${time}${fraction ? "." + String(fraction).padStart(3, "0") : ""}`;
}
