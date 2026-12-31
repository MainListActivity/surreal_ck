// 仅本地静态构建产物；检查真实 DOM，不导航到下载文件或外部服务。
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

const base = process.env.GATE_MARKETING_URL ?? "http://127.0.0.1:18881";
const release = "https://github.com/MainListActivity/surreal_ck/releases/download/v0.1.4/";
const devices = {
  mac: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", asset: "Jiji-macos-universal.dmg", label: "macOS" },
  windows: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", asset: "Jiji-windows-x64.exe", label: "Windows" },
  android: { userAgent: "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36", asset: "Jiji-android.apk", label: "Android" },
  iphone: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_7 like Mac OS X) AppleWebKit/605.1.15 Version/17.7 Mobile/15E148 Safari/604.1", asset: null, label: null },
  linux: { userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", asset: "Jiji-linux-x64.tar.gz", label: "Linux" },
} as const;
const cases = [
  { name: "zh-desktop", path: "/zh/", locale: "zh-CN", device: "mac", mobile: false, timeZone: "America/Phoenix", clock: "13:11", capture: true },
  { name: "en-desktop", path: "/", locale: "en-US", device: "windows", mobile: false, timeZone: "Asia/Shanghai", clock: "04:11", capture: true },
  { name: "zh-mobile", path: "/zh/", locale: "zh-CN", device: "android", mobile: true, timeZone: "Asia/Shanghai", clock: "04:11", capture: true },
  { name: "en-mobile", path: "/", locale: "en-US", device: "iphone", mobile: true, timeZone: "America/Phoenix", clock: "13:11", capture: true },
  { name: "zh-bankruptcy", path: "/zh/bankruptcy/", locale: "zh-CN", device: "linux", mobile: false, timeZone: "America/Phoenix", clock: "13:11", capture: false },
] as const;

for (const entry of cases) {
  test(`download release: ${entry.name} device matching and unpublished metadata`, async ({ browser }, testInfo) => {
    const device = devices[entry.device];
    const viewport = entry.mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
    const context = await browser.newContext({
      userAgent: device.userAgent, viewport, deviceScaleFactor: 1, isMobile: entry.mobile, hasTouch: entry.mobile,
      locale: entry.locale, timezoneId: entry.timeZone, reducedMotion: "reduce",
    });
    try {
      await context.route("**/*", (route) => new URL(route.request().url()).origin === new URL(base).origin
        ? route.continue() : route.abort());
      const page = await context.newPage();
      await page.goto(new URL(entry.path, base).href, { waitUntil: "load" });
      const section = page.locator("#download");
      const zh = entry.locale === "zh-CN";
      const download = section.locator("[data-client-download]");
      const web = section.locator("[data-download-web]");
      const planned = section.locator("[data-upcoming-release]");
      await expect(section).toBeVisible();
      await expect(section.locator(".current-release")).toContainText("v0.1.4");
      const releaseTime = section.locator("[data-current-time]");
      await expect(releaseTime).toBeVisible();
      await expect(releaseTime).toHaveAttribute("datetime", "2026-12-29T20:11:56Z");
      await expect(releaseTime).toContainText(entry.clock);
      await expect(releaseTime).toContainText(`(${entry.timeZone})`);
      // 同一时刻在 Phoenix 为 29 日、上海为 30 日；不要固定北京时间或原始 UTC。
      await expect(releaseTime).toContainText(zh ? (entry.timeZone === "Asia/Shanghai" ? "30日" : "29日") : (entry.timeZone === "Asia/Shanghai" ? "Dec 30" : "Dec 29"));
      if (device.asset) {
        await expect(download).toBeVisible();
        await expect(download).toHaveAttribute("href", release + device.asset);
        await expect(download).toContainText(device.label!);
        await expect(section.locator("[data-platform].recommended")).toHaveCount(1);
        await expect(section.locator("[data-match-badge]:visible")).toHaveCount(1);
        await expect(section.locator("[data-current-release-link]:visible")).toHaveCount(2);
      } else {
        await expect(download).toBeHidden();
        await expect(download).not.toHaveAttribute("href", /.+/);
        await expect(web).toHaveAttribute("data-web-only", "");
        await expect(web).toHaveClass(/button-primary/);
        await expect(section.locator("[data-current-release-link]:visible")).toHaveCount(0);
        await expect(section.locator("#download-title")).toHaveText("Use Jiji in your browser");
      }
      await expect(web).toBeVisible();
      await expect(section.locator("[data-platform] a, select")).toHaveCount(0);
      await expect(planned.getByRole("heading", { name: zh ? "0.1.5 计划版本说明" : "Planned 0.1.5 release notes" })).toBeVisible();
      for (const field of ["version", "time", "size", "checksum"]) {
        await expect(planned.locator(`[data-draft-${field}]`)).toHaveText(zh ? "待发布填写" : "Pending release");
      }
      await expect(planned).toContainText(zh ? "0.1.4 及更早的正式发布版本从未保存聊天记录" : "Version 0.1.4 and earlier public releases never saved chat history");
      await expect(planned).toContainText(zh ? "不会离线补发" : "there is no later delivery");
      await expect(planned).toContainText(zh ? "其他系统打开网页会议" : "Other systems open meetings on the web");
      await expect(planned).toContainText(zh ? "读取前清除" : "cleared before reading");
      await expect(planned).toContainText(zh ? "保留原钥匙串" : "Keep the existing Keychain");
      await expect(planned.locator('a[href*="/releases/"], a[href*="/v0.1.5/"]')).toHaveCount(0);
      await expect(section.locator('a[href*="/v0.1.5/"]')).toHaveCount(0);
      const geometry = await section.evaluate((element) => ({ width: element.clientWidth, scroll: element.scrollWidth }));
      expect(geometry.scroll).toBeLessThanOrEqual(geometry.width + 1);

      if (entry.capture) {
        await page.evaluate(() => document.fonts.ready);
        const imageName = `download-${entry.name}.png`;
        const image = await section.screenshot({ path: testInfo.outputPath(imageName), animations: "disabled" });
        await writeFile(testInfo.outputPath(`download-${entry.name}.json`), JSON.stringify({
          sourceSha: process.env.GATE_SOURCE_SHA ?? null,
          buildSha: process.env.GATE_BUILD_SHA ?? null,
          route: entry.path, device: entry.device, viewport, pixelWidth: image.readUInt32BE(16), pixelHeight: image.readUInt32BE(20),
          sha256: createHash("sha256").update(image).digest("hex"), bytes: image.length, image: imageName,
          matchedDownload: device.asset ? release + device.asset : null,
          currentReleaseTime: await releaseTime.textContent(), timezone: entry.timeZone, upcomingPublished: false,
        }, null, 2) + "\n");
      }
    } finally {
      await context.close();
    }
  });
}
