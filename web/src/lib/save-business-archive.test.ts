import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  archiveSaveMessage, businessArchiveName, MAX_BUFFERED_ARCHIVE_BYTES, requireCompleteBusinessTar, requireCompleteTar,
  saveArchive, saveBusinessArchive,
} from "./save-business-archive";

const tarType = "application/x-tar";
const signal = new AbortController().signal;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function archive(marker = "EXPORT_OK", payload = "workspace-business-v1\n") {
  const bytes = new Uint8Array(3072);
  bytes[127] = 7;
  bytes.set(new TextEncoder().encode(marker), 1024);
  bytes.set(new TextEncoder().encode(payload), 1536);
  return bytes;
}
const response = (bytes: Uint8Array<ArrayBuffer>) => new Response(bytes, { headers: { "content-type": tarType } });

test("keeps safe Chinese workspace names, bounded UTF-8 and a fixed TAR extension", () => {
  expect(businessArchiveName("华夏·中文导出验收")).toBe("华夏·中文导出验收.tar");
  expect(businessArchiveName("  . . ")).toBe("workspace.tar");
  expect(businessArchiveName("NUL")).toBe("workspace.tar");
  expect(businessArchiveName("../应收/台账\\明细\u202e")).toBe("应收_台账_明细.tar");
  expect(new TextEncoder().encode(businessArchiveName("明细".repeat(100))).byteLength).toBeLessThanOrEqual(200);
});

test("explicit cancel does not send an export or start a browser download", async () => {
  let starts = 0;
  let downloads = 0;
  const result = await saveBusinessArchive(async () => { starts++; return response(archive()); }, signal, "样例",
    { showSaveFilePicker: async () => { throw new DOMException("closed", "AbortError"); } }, undefined,
    () => { downloads++; });
  expect([result, starts, downloads]).toEqual(["cancelled", 0, 0]);
});

test("unavailable picker uses exactly one bounded fallback and preserves business and meeting TAR bytes", async () => {
  for (const validate of [requireCompleteBusinessTar, requireCompleteTar]) {
    const data = archive();
    let starts = 0;
    let downloads = 0;
    let chunks = 0;
    let downloaded: Blob | undefined;
    const mock = new ReadableStream<Uint8Array>({
      pull(controller) {
        const pos = chunks++ * 7;
        if (pos >= data.length) controller.close();
        else controller.enqueue(data.subarray(pos, pos + 7));
      },
    });
    const result = await saveArchive(async () => {
      starts++;
      return new Response(mock, { headers: { "content-type": tarType } });
    }, signal, "test.tar", validate,
    { showSaveFilePicker: async () => { throw new DOMException("unavailable", "SecurityError"); } }, undefined,
    (blob, name) => { expect(name).toBe("test.tar"); downloads++; downloaded = blob; });
    expect([result, starts, downloads, downloaded!.size]).toEqual(["download", 1, 1, data.length]);
    expect(digest(new Uint8Array(await downloaded!.arrayBuffer()))).toBe(digest(data));
  }
});

test("known oversized length cancels before reading; unknown 129 MiB stops at the first block past 128 MiB", async () => {
  const block = 1024 * 1024;
  for (const known of [true, false]) {
    let cancelled = false;
    let reads = 0;
    let downloads = 0;
    const source = new Uint8Array(block);
    const stream = new ReadableStream<Uint8Array>({
      pull(c) { reads++; c.enqueue(source); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const headers = { "content-type": tarType, ...(known ? { "content-length": String(129 * block) } : {}) };
    await expect(saveBusinessArchive(async () => new Response(stream, { headers }), signal, "例", {}, undefined,
      () => { downloads++; })).rejects.toMatchObject({ kind: "needs-picker" });
    expect([reads, cancelled, downloads]).toEqual([known ? 0 : (MAX_BUFFERED_ARCHIVE_BYTES / block) + 1, true, 0]);
  }
});

test("disk streaming writes beyond the fallback cap, and a write or transport failure never starts again", async () => {
  for (const fail of [false, true]) {
    const data = archive();
    const written: Uint8Array[] = [];
    let starts = 0;
    let downloads = 0;
    let closed = false;
    const promise = saveBusinessArchive(async () => { starts++; return response(data); }, signal, "样例",
      { showSaveFilePicker: async () => ({ createWritable: async () => new WritableStream({
        write(chunk) { written.push(chunk); if (fail) throw new DOMException("interrupted", "AbortError"); },
        close() { closed = true; },
      }) }) }, 1024, () => { downloads++; });
    if (fail) await expect(promise).rejects.toMatchObject({ kind: "interrupted" });
    else expect(await promise).toBe("saved");
    expect([starts, downloads, closed]).toEqual([1, 0, !fail]);
    expect(digest(written[0])).toBe(digest(data));
  }
});

test("confirmed second-pass change, truncation, transfer failure and server refusal stay distinguishable", async () => {
  const changed = archive("EXPORT_CHANGED", "workspace-business-changed-v1");
  // The prior success predicate rejects a new change trailer as incomplete.
  const oldSuccess = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(-2048, -2038)) === "EXPORT_OK\0";
  expect(oldSuccess(changed)).toBe(false);
  expect(oldSuccess(archive())).toBe(true);
  for (const [bytes, kind] of [[changed, "changed"], [changed.slice(0, -512), "interrupted"],
    [archive().slice(0, -1), "interrupted"]] as const) {
    await expect(saveBusinessArchive(async () => response(bytes), signal, "样例", {}, undefined, () => {
      throw new Error("invalid archive must not be offered as a download");
    })).rejects.toMatchObject({ kind });
  }
  for (const [status, kind] of [[429, "limit"], [403, "server"]] as const) {
    await expect(saveBusinessArchive(async () => new Response(null, { status }), signal, "例", {}))
      .rejects.toMatchObject({ kind });
  }
  let starts = 0;
  const broken = new ReadableStream({ pull(c) { c.error(new Error("broken stream")); } });
  await expect(saveBusinessArchive(async () => {
    starts++; return new Response(broken, { headers: { "content-type": tarType } });
  }, signal, "例", {})).rejects.toMatchObject({ kind: "interrupted" });
  expect(starts).toBe(1);
  for (const english of [true, false]) {
    const messages = ["needs-picker", "server", "changed", "interrupted"].map(
      x => archiveSaveMessage(x as "needs-picker" | "server" | "changed" | "interrupted", english));
    expect(new Set(messages).size).toBe(4);
  }
});
