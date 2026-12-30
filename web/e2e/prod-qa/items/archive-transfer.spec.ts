import { qaEnv } from "../helpers/env";
import { test, expect } from "../helpers/session";

test.skip(process.env.ITEM !== "archive-transfer", "仅单独选择时执行");

test("合成工作区业务包可完整下载并记录传输耗时", async ({ authedPage: page }) => {
  test.setTimeout(480_000);
  const { baseUrl, workspaceSlug: slug } = qaEnv();
  if (baseUrl !== "https://l.maplayer.top" || !slug || !/^(qa|kit)-[a-z0-9-]{1,60}$/.test(slug)) {
    throw new Error("Expected a configured synthetic workspace");
  }
  await page.addInitScript(() => Object.defineProperty(window, "showSaveFilePicker", { value: undefined }));
  const settings = baseUrl + "/w/" + slug + "/admin";
  await page.goto(settings, { waitUntil: "domcontentloaded" });
  const button = page.getByRole("button", { name: /^(导出业务数据|Export business data)$/ });
  await expect(button).toBeEnabled({ timeout: 60_000 });
  expect(page.url()).toBe(settings);
  const endpoint = baseUrl + "/api/workspaces/" + slug + "/business-export";
  await page.evaluate(() => performance.clearResourceTimings());
  const [download, response] = await Promise.all([
    page.waitForEvent("download", { timeout: 390_000 }),
    page.waitForResponse(r => r.url() === endpoint && r.request().method() === "GET", { timeout: 90_000 }),
    button.click(),
  ]);
  try {
    expect(response.status()).toBe(200);
    expect(await download.failure()).toBeNull();
    const metrics = await page.evaluate(url => {
      const entry = performance.getEntriesByName(url).at(-1) as PerformanceResourceTiming | undefined;
      if (!entry) throw new Error("Missing resource timing");
      return [Math.round(entry.responseStart - entry.startTime), Math.round(entry.duration),
        entry.encodedBodySize, entry.decodedBodySize];
    }, endpoint);
    expect(metrics[2]).toBeGreaterThan(0);
    expect(metrics[3]).toBeGreaterThan(0);
    expect(metrics[3] % 512).toBe(0);
    const gzip = (await response.headerValue("content-encoding")) === "gzip";
    const control = await page.evaluate(async () => {
      const start = performance.now();
      const response = await fetch("/claims-reconciliation/enterprise-ledger.xlsx", { cache: "no-store" });
      const head = performance.now();
      const data = await response.arrayBuffer();
      if (!response.ok || new Uint8Array(data)[0] !== 80) throw new Error("Missing control file");
      return [Math.round(head - start), Math.round(performance.now() - start), data.byteLength];
    });
    console.log("ARCHIVE_TRANSFER " + [Number(gzip), ...metrics, ...control].join(" "));
  } finally {
    await download.delete();
  }
});
