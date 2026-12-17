/// <reference lib="webworker" />
import { editorRuntime } from "./i18n/editor-runtime";

import { parseXlsxImport } from "./xlsx-import";
import type { Locale } from "./i18n/locale";

self.onmessage = async (event: MessageEvent<{ data: ArrayBuffer; fileName: string; language?: Locale }>) => {
  try {
    const naming = event.data.language === "en" ? (await import("./i18n/office.en")).officeEn.importNaming : undefined;
    const parsed = parseXlsxImport(event.data.data, event.data.fileName, naming);
    self.postMessage({ ok: true, parsed });
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause);
    self.postMessage({ ok: false, error: error.split(/\r?\n/u, 1)[0] ?? editorRuntime(event.data.language).parseFailed });
  }
};
