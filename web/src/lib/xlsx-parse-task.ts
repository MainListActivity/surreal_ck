import { editorRuntime } from "./i18n/editor-runtime";
import type { ParsedXlsxImport } from "./xlsx-import";
import type { Locale } from "./i18n/locale";
import { SPREADSHEET_IMPORT_MAX_BYTES, spreadsheetImportSizeError } from "./spreadsheet-import-limits";

export type XlsxParserWorker = {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage: (message: unknown, transfer: Transferable[]) => void;
  terminate: () => void;
};

export type XlsxFileLike = {
  name: string;
  size?: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
};

export function createXlsxParseTask(
  file: XlsxFileLike,
  createWorker: () => XlsxParserWorker = defaultWorker,
  language?: Locale,
): { promise: Promise<ParsedXlsxImport>; cancel: () => void } {
  const worker = createWorker();
  let settled = false;
  let rejectPromise: (reason: unknown) => void = () => undefined;

  const promise = new Promise<ParsedXlsxImport>((resolve, reject) => {
    rejectPromise = reject;
    worker.onmessage = (event) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      const message = event.data as
        | { ok: true; parsed: ParsedXlsxImport }
        | { ok: false; error: string };
      if (message.ok) resolve(message.parsed);
      else reject(new Error(message.error));
    };
    worker.onerror = () => {
      if (settled) return;
      settled = true;
      worker.terminate();
      reject(new Error(editorRuntime(language).checkFile));
    };
    if (typeof file.size === "number" && file.size > SPREADSHEET_IMPORT_MAX_BYTES) {
      settled = true;
      worker.terminate();
      reject(spreadsheetImportSizeError(file.size, language));
      return;
    }
    void file.arrayBuffer().then((data) => {
      if (settled) return;
      if (data.byteLength > SPREADSHEET_IMPORT_MAX_BYTES) {
        settled = true;
        worker.terminate();
        reject(spreadsheetImportSizeError(data.byteLength, language));
        return;
      }
      worker.postMessage({ data, fileName: file.name, ...(language ? { language } : {}) }, [data]);
    }, (cause) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      reject(cause);
    });
  });

  return {
    promise,
    cancel: () => {
      if (settled) return;
      settled = true;
      worker.terminate();
      rejectPromise(abortError(language));
    },
  };
}

function defaultWorker(): XlsxParserWorker {
  return new Worker(new URL("./xlsx-import.worker.ts", import.meta.url), { type: "module" });
}

function abortError(language?: Locale): Error {
  const error = new Error(editorRuntime(language).parseCancelled);
  error.name = "AbortError";
  return error;
}
