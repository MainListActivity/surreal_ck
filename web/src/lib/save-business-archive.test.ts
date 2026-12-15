import { expect, test } from "bun:test";
import { businessArchiveName, saveBusinessArchive } from "./save-business-archive";

test("keeps safe Chinese workspace names, bounded UTF-8 and a fixed TAR extension", () => {
  expect(businessArchiveName("华夏·中文导出验收")).toBe("华夏·中文导出验收.tar");
  expect(businessArchiveName("  . . ")).toBe("workspace.tar");
  expect(businessArchiveName("NUL")).toBe("workspace.tar");
  expect(businessArchiveName("../应收/台账\\明细\u202e")).toBe("应收_台账_明细.tar");
  expect(new TextEncoder().encode(businessArchiveName("明细".repeat(100))).byteLength).toBeLessThanOrEqual(200);
});

test("browser commits only after both archive marker and complete trailer", async () => {
  for (const n of [0, 1, 512, 1024, 2048, 2500]) {
    let committed = false;
    let discarded = false;
    const stream = new WritableStream<Uint8Array>({
      close() { committed = true; },
      abort() { discarded = true; },
    });
    const data = new Uint8Array(5120);
    data.set(new TextEncoder().encode("EXPORT_OK"), 3072);
    data.set(new TextEncoder().encode("workspace-business-v1\n"), 3584);
    const promise = saveBusinessArchive(async () => new Response(new ReadableStream({
      start(c) {
        for (let pos = 0; pos < data.length - n; pos += 97) c.enqueue(data.slice(pos, Math.min(pos + 97, data.length - n)));
        c.close();
      },
    }), { headers: { "content-type": "application/x-tar" } }), new AbortController().signal, "样例",
    { showSaveFilePicker: async () => ({ createWritable: async () => stream }) });
    if (n) await expect(promise).rejects.toThrow();
    else expect(await promise).toBe("saved");
    expect(committed).toBe(!n);
    expect(discarded).toBe(!!n);
  }
});

test("fallback cancels at the first byte over its budget and requests a streaming picker", async () => {
  let cancelled = false;
  let reads = 0;
  const response = new Response(new ReadableStream({
    pull(c) { c.enqueue(new Uint8Array(++reads === 1 ? 1024 : 1)); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }), { headers: { "content-type": "application/x-tar" } });
  await expect(saveBusinessArchive(async () => response, new AbortController().signal, "例", {}, 1024))
    .rejects.toThrow("export-needs-file-picker");
  expect(reads).toBe(2);
  expect(cancelled).toBe(true);
});

test("no success on rate limit, picker cancellation or failed file close", async () => {
  const signal = new AbortController().signal;
  let started = false;
  await expect(saveBusinessArchive(async () => {
    started = true;
    return new Response();
  }, signal, "导出样本", { showSaveFilePicker: async input => {
    expect(input.suggestedName).toBe("导出样本.tar");
    throw new DOMException("dismissed", "AbortError");
  } })).rejects.toThrow();
  expect(started).toBe(false);
  await expect(saveBusinessArchive(async () => new Response(null, { status: 429 }), signal, "例", {}))
    .rejects.toThrow("export-busy");
  const bytes = new Uint8Array(3072);
  bytes.set(new TextEncoder().encode("EXPORT_OK"), 1024);
  bytes.set(new TextEncoder().encode("workspace-business-v1\n"), 1536);
  const writer = new WritableStream<Uint8Array>({ close() { throw new Error("save-failed"); } });
  await expect(saveBusinessArchive(async () => new Response(bytes, { headers: { "content-type": "application/x-tar" } }),
    signal, "例", { showSaveFilePicker: async () => ({ createWritable: async () => writer }) }))
    .rejects.toThrow("save-failed");
});
