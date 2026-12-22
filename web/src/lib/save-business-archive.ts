import { archiveLabel } from "@surreal-ck/shared/archive-name";
import { downloadFile } from "./download-file";

type BrowserSave = {
  showSaveFilePicker?: (input: { suggestedName: string }) => Promise<{
    createWritable(): Promise<WritableStream<Uint8Array>>;
  }>;
};

export const MAX_BUFFERED_ARCHIVE_BYTES = 128 * 1024 * 1024;
const slabBytes = 256 * 1024;
type Failure = "limit" | "needs-picker" | "server" | "interrupted" | "changed";
export class ArchiveSaveError extends Error {
  constructor(public readonly kind: Failure, options?: ErrorOptions) {
    super(kind, options);
  }
}

export function businessArchiveName(workspaceName: string) {
  return (archiveLabel(workspaceName, 196) || "workspace") + ".tar";
}

function contentLength(res: Response) {
  const value = res.headers.get("content-length");
  const encoded = res.headers.get("content-encoding");
  return value && /^\d+$/u.test(value) && (!encoded || encoded === "identity") ? Number(value) : undefined;
}

export function requireCompleteTar(tail: Uint8Array, size: number) {
  if (size < 1536 || size % 512 || tail.subarray(-1024).some(b => b !== 0)) {
    throw new ArchiveSaveError("interrupted");
  }
}

export function requireCompleteBusinessTar(tail: Uint8Array, size: number) {
  requireCompleteTar(tail, size);
  const read = (offset: number, count: number) => new TextDecoder().decode(tail.subarray(offset, offset + count));
  if (size >= 2048 && read(0, 15) === "EXPORT_CHANGED\0" &&
      read(512, 29) === "workspace-business-changed-v1" && tail.subarray(541).every(b => b === 0)) {
    throw new ArchiveSaveError("changed");
  }
  if (size < 3072 || read(0, 10) !== "EXPORT_OK\0" ||
      read(512, 22) !== "workspace-business-v1\n" || tail.subarray(534).some(b => b !== 0)) {
    throw new ArchiveSaveError("interrupted");
  }
}

export async function saveArchive(
  start: () => Promise<Response>, signal: AbortSignal, name: string,
  validate: (tail: Uint8Array<ArrayBuffer>, size: number) => void,
  browser: BrowserSave = window as BrowserSave, bufferLimit = MAX_BUFFERED_ARCHIVE_BYTES,
  browserDownload: typeof downloadFile = downloadFile,
) {
  const limit = Math.min(MAX_BUFFERED_ARCHIVE_BYTES, bufferLimit);
  signal.throwIfAborted();
  let handle: Awaited<ReturnType<NonNullable<BrowserSave["showSaveFilePicker"]>>> | undefined;
  try {
    handle = await browser.showSaveFilePicker?.({ suggestedName: name });
  } catch (error) {
    // Only the picker itself can report a user dismissing the chooser.
    if (error instanceof DOMException && error.name === "AbortError") return "cancelled" as const;
  }
  signal.throwIfAborted();
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  try {
    writer = (await handle?.createWritable())?.getWriter();
  } catch {
    // No fetch has been made yet. Use the bounded fallback once.
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let slab: Uint8Array<ArrayBuffer> | undefined;
  let slabFill = 0;
  let allocated = 0;
  let size = 0;
  const tail = new Uint8Array(2048);
  let filled = 0;
  try {
    signal.throwIfAborted();
    let res: Response;
    try { res = await start(); }
    catch (cause) {
      const status = typeof cause === "object" && cause !== null && "status" in cause ? cause.status : undefined;
      throw new ArchiveSaveError(status === 429 ? "limit" : typeof status === "number" ? "server" : "interrupted", { cause });
    }
    const length = contentLength(res);
    const reject = res.status === 429 ? "limit"
      : !res.ok || !res.body || res.headers.get("content-type") !== "application/x-tar" ? "server"
      : !writer && length !== undefined && length > limit ? "needs-picker" : undefined;
    if (reject) {
      await res.body?.cancel().catch(() => {});
      throw new ArchiveSaveError(reject);
    }
    reader = res.body!.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      signal.throwIfAborted();
      size += value.byteLength;
      if (!writer && size > limit) throw new ArchiveSaveError("needs-picker");
      if (writer) await writer.write(value);
      else {
        // A stream may yield tiny chunks. Bound both payload and array entries.
        for (let offset = 0; offset < value.byteLength;) {
          if (!slab || slabFill === slab.byteLength) {
            slab = new Uint8Array(Math.min(slabBytes, limit - allocated));
            slabFill = 0;
            allocated += slab.byteLength;
            parts.push(slab);
          }
          const count = Math.min(slab.byteLength - slabFill, value.byteLength - offset);
          slab.set(value.subarray(offset, offset + count), slabFill);
          slabFill += count;
          offset += count;
        }
      }
      const end = value.subarray(-tail.length);
      const keep = Math.min(filled, tail.length - end.length);
      tail.copyWithin(0, filled - keep, filled);
      tail.set(end, keep);
      filled = keep + end.length;
    }
    signal.throwIfAborted();
    if (length !== undefined && size !== length) throw new ArchiveSaveError("interrupted");
    validate(tail.subarray(0, filled), size);
    if (writer) await writer.close();
    // Blob construction occurs once, after validation, only for <=128 MiB.
    else {
      if (slab) parts[parts.length - 1] = slab.subarray(0, slabFill);
      browserDownload(new Blob(parts, { type: "application/x-tar" }), name);
    }
    return writer ? "saved" as const : "download" as const;
  } catch (cause) {
    await reader?.cancel().catch(() => {});
    await writer?.abort().catch(() => {});
    if (cause instanceof ArchiveSaveError) throw cause;
    throw new ArchiveSaveError("interrupted", { cause });
  } finally {
    parts.length = 0;
  }
}

export function saveBusinessArchive(
  start: () => Promise<Response>, signal: AbortSignal, workspaceName: string, browser?: BrowserSave, bufferLimit?: number,
  browserDownload?: typeof downloadFile,
) {
  return saveArchive(start, signal, businessArchiveName(workspaceName), requireCompleteBusinessTar, browser, bufferLimit, browserDownload);
}

export function archiveSaveMessage(kind: Failure | "saved" | "download" | "cancelled", english: boolean): string {
  const messages: Record<typeof kind, readonly [string, string]> = {
    saved: ["导出完成，文件已保存。", "Export complete. File saved."],
    download: ["导出完成，已交给浏览器下载。请在下载列表中确认文件已保存。", "Export complete. Check your browser’s downloads to confirm the file was saved."],
    cancelled: ["导出已取消。", "Export cancelled."],
    limit: ["正在导出或刚申请过导出，请稍候 1 分钟再试。", "An export is running or was just requested. Wait a minute, then try again."],
    "needs-picker": ["保存窗口不可用，且导出包超过浏览器下载的 128 MiB 上限。请启用保存窗口后再试。", "The save window is unavailable, and the archive exceeds the 128 MiB browser-download limit. Enable the save window and try again."],
    server: ["服务端未接受此次导出请求。请确认当前工作区和导出权限后重试。", "The server did not accept this export. Check your workspace and export permissions before trying again."],
    interrupted: ["保存或传输中断，文件未完整保存。请重新导出。", "Saving or transfer was interrupted. The complete file was not saved. Export again."],
    changed: ["内容在导出过程中发生变化，本次文件未保存。请在内容稳定后重新导出。", "Content changed during export. The file was not saved. Export again once the content is stable."],
  };
  return messages[kind][english ? 1 : 0];
}
