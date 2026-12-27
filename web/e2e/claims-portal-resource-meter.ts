import type { CDPSession } from "@playwright/test";
import { readFileSync } from "node:fs";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

export const claimsProbeNetwork = { latency: 400, downloadThroughput: 50_000, uploadThroughput: 50_000, offline: false };
const staticPath = /^\/assets\/[\w.-]+-[\w-]{8}\.(?:js|css)$/u;

type Row = {
  file?: string; origin: "fixture" | "external"; start: number; stamp: number; end?: number;
  decoded: number; encoded: number; transfer: number; cached: boolean; revalidated: boolean; failed: boolean;
};

/** Same-browser CDP timing/transfer events. Only fixture build filenames, never URLs,
 * credentials, request headers/bodies or storage are retained in the measurement. */
export function claimsResourceMeter(cdp: CDPSession, origin: string) {
  const active = new Map<string, Row>();
  const rows: Row[] = [];
  cdp.on("Network.requestWillBeSent", event => {
    const url = new URL(event.request.url);
    const previous = active.get(event.requestId);
    if (previous && event.redirectResponse) {
      previous.end = previous.start + (event.timestamp - previous.stamp) * 1000;
      previous.transfer = event.redirectResponse.encodedDataLength;
    }
    const local = url.origin === origin;
    const file = local && staticPath.test(url.pathname) ? url.pathname
      : local && event.type === "Document" && url.pathname.startsWith("/claims/") ? "/claims-start.html" : undefined;
    const row: Row = { file, origin: local ? "fixture" : "external", start: event.wallTime * 1000, stamp: event.timestamp,
      decoded: 0, encoded: 0, transfer: 0, cached: false, revalidated: false, failed: false };
    active.set(event.requestId, row); rows.push(row);
  });
  cdp.on("Network.requestServedFromCache", event => { const row = active.get(event.requestId); if (row) row.cached = true; });
  cdp.on("Network.responseReceived", event => {
    const row = active.get(event.requestId);
    if (row) { row.cached ||= !!event.response.fromDiskCache || !!event.response.fromPrefetchCache; row.revalidated ||= event.response.status === 304; }
  });
  cdp.on("Network.dataReceived", event => {
    const row = active.get(event.requestId);
    if (row) { row.decoded += event.dataLength; row.encoded += event.encodedDataLength; }
  });
  cdp.on("Network.loadingFinished", event => {
    const row = active.get(event.requestId);
    if (row) { row.end = row.start + (event.timestamp - row.stamp) * 1000; row.transfer = event.encodedDataLength; }
    active.delete(event.requestId);
  });
  cdp.on("Network.loadingFailed", event => {
    const row = active.get(event.requestId); if (row) row.failed = true;
    active.delete(event.requestId);
  });
  const sizes = new Map<string, {raw:number; gzip:number; br:number}>();
  function phase(start: number, end: number) {
    const selected = rows.filter(row => row.start >= start - 5 && row.start <= end + 5);
    const local = selected.filter(row => row.origin === "fixture");
    const completed = local.filter(row => row.end !== undefined && row.end <= end + 5);
    const files = [...new Set(local.flatMap(row => row.file ? [row.file] : []))].sort();
    const fileBytes = files.reduce((total, file) => {
      let size = sizes.get(file);
      if (!size) {
        const data = readFileSync(new URL("../../dist/claims-portal-browser" + file, import.meta.url));
        size = { raw: data.length, gzip: gzipSync(data, { level: 9 }).length,
          br: brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length };
        sizes.set(file, size);
      }
      return {raw: total.raw + size.raw, gzip: total.gzip + size.gzip, br: total.br + size.br};
    }, {raw:0,gzip:0,br:0});
    return { ms: Math.round(end - start), started: local.length, completed: completed.length,
      pendingOrFailed: local.length - completed.length, failed: local.filter(row => row.failed).length,
      externalFixtureRequests: selected.length - local.length, staticRequests: local.filter(row => row.file).length,
      uniqueStatic: files.length, staticFiles: files, cachedStatic: local.filter(row => row.file && row.cached).length,
      revalidatedStatic: local.filter(row => row.file && row.revalidated).length,
      completedDecoded: completed.reduce((sum,row) => sum + row.decoded,0),
      completedEncoded: completed.reduce((sum,row) => sum + row.encoded,0),
      completedTransfer: completed.reduce((sum,row) => sum + row.transfer,0), fileBytes };
  }
  return { phase };
}
