import { expect, test } from "bun:test";
import { saveBusinessArchive } from "./save-business-archive";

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
    }), { headers: { "content-type": "application/x-tar" } }), new AbortController().signal,
    { showSaveFilePicker: async () => ({ createWritable: async () => stream }) });
    if (n) await expect(promise).rejects.toThrow();
    else await promise;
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
  await expect(saveBusinessArchive(async () => response, new AbortController().signal, {}, 1024))
    .rejects.toThrow("export-needs-file-picker");
  expect(reads).toBe(2);
  expect(cancelled).toBe(true);
});
