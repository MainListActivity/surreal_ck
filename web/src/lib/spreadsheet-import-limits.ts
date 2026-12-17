import { editorRuntime } from "./i18n/editor-runtime";
import type { Locale } from "./i18n/locale";

export const SPREADSHEET_IMPORT_MAX_BYTES = 10 * 1024 * 1024;

export function spreadsheetImportSizeError(byteLength: number, language?: Locale): Error {
  const size = formatMiB(byteLength);
  const limit = formatMiB(SPREADSHEET_IMPORT_MAX_BYTES);
  return new Error(editorRuntime(language).sizeLimit(size, limit));
}

export function assertSpreadsheetImportSize(byteLength: number, language?: Locale): void {
  if (byteLength > SPREADSHEET_IMPORT_MAX_BYTES) throw spreadsheetImportSizeError(byteLength, language);
}

function formatMiB(byteLength: number): string {
  return `${(byteLength / 1024 / 1024).toFixed(1)} MiB`;
}
