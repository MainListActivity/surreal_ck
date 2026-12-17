import { archiveLabel } from "@surreal-ck/shared/archive-name";
import { downloadFile } from "./download-file";

type BrowserSave = {
  showSaveFilePicker?: (input: { suggestedName: string }) => Promise<{
    createWritable(): Promise<WritableStream<Uint8Array>>;
  }>;
};

const MAX_BUFFERED_BYTES = 128 * 1024 * 1024;

export function businessArchiveName(workspaceName: string) {
  return (archiveLabel(workspaceName, 196) || "workspace") + ".tar";
}

export async function saveBusinessArchive(
  start: () => Promise<Response>, signal: AbortSignal, workspaceName: string, browser: BrowserSave = window as BrowserSave,
  bufferLimit = MAX_BUFFERED_BYTES,
) {
  const name = businessArchiveName(workspaceName);
  const handle = await browser.showSaveFilePicker?.({ suggestedName: name });
  signal.throwIfAborted();
  const res = await start();
  if (res.status === 429) throw new Error("export-busy");
  if (!res.ok || !res.body || res.headers.get("content-type") !== "application/x-tar") throw new Error("export-failed");
  const writer = (await handle?.createWritable())?.getWriter();
  const reader = res.body.getReader();
  const parts: BlobPart[] = [];
  let size = 0;
  let tail = new Uint8Array();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      signal.throwIfAborted();
      size += chunk.value.length;
      if (!writer && size > Math.min(MAX_BUFFERED_BYTES, bufferLimit || MAX_BUFFERED_BYTES)) throw new Error("export-needs-file-picker");
      if (writer) await writer.write(chunk.value);
      else parts.push(chunk.value.slice());
      const end = chunk.value.subarray(-2048);
      const next = new Uint8Array(tail.length + end.length);
      next.set(tail);
      next.set(end, tail.length);
      tail = next.slice(-2048);
    }
    signal.throwIfAborted();
    const read = (offset: number, count: number) => new TextDecoder().decode(tail.subarray(offset, offset + count));
    // Don't commit a truncated download even if the proxy closed the body cleanly.
    if (size < 3072 || size % 512 || read(0, 10) !== "EXPORT_OK\0" ||
      read(512, 22) !== "workspace-business-v1\n" || tail.subarray(534).some(b => b !== 0)) {
      throw new Error("export-incomplete");
    }
    if (writer) await writer.close();
    else downloadFile(new Blob(parts, { type: "application/x-tar" }), name);
    // Only the picker confirms durable close. A browser download may still be cancelled.
    return writer ? "saved" as const : "download" as const;
  } catch (err) {
    await reader.cancel().catch(() => {});
    await writer?.abort().catch(() => {});
    throw err;
  }
}
