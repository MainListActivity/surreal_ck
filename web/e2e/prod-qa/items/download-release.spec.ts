// 仅本地静态构建产物；检查真实 DOM，不导航到下载文件或外部服务。
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

const base = process.env.GATE_MARKETING_URL ?? "http://127.0.0.1:18881";
const release = "https://github.com/MainListActivity/surreal_ck/releases/download/v0.1.5/";
const devices = {
  mac: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", asset: "Jiji-macos-universal.dmg", sizeBytes: 56148964, sizeLabel: "56,148,964 B", sha256: "b12ac1e5959c8b1bf6cc038f9d0d53f9a0389a5f41d641dc69e778a0e51717d7", label: "macOS" },
  windows: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", asset: "Jiji-windows-x64.exe", sizeBytes: 67902464, sizeLabel: "67,902,464 B", sha256: "acbd06b52c93b32120cdea38351f688918595c5d58ace32bc21fafffa907f1a0", label: "Windows" },
  android: { userAgent: "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36", asset: "Jiji-android.apk", sizeBytes: 155519080, sizeLabel: "155,519,080 B", sha256: "f381ad8e1ac35af94890fc721864912a64002a4e6f4ef4073ccf613ba77a282f", label: "Android" },
  iphone: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_7 like Mac OS X) AppleWebKit/605.1.15 Version/17.7 Mobile/15E148 Safari/604.1", asset: null, sizeBytes: null, sizeLabel: null, sha256: null, label: null },
  linux: { userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", asset: "Jiji-linux-x64.tar.gz", sizeBytes: 25759803, sizeLabel: "25,759,803 B", sha256: "c33054681ef268f22d65d7cc1da9d5ee4948e8de00a6077300e888ccb7d743bc", label: "Linux" },
} as const;
const cases = [
  { name: "zh-desktop", path: "/zh/", locale: "zh-CN", device: "mac", mobile: false, timeZone: "America/Phoenix", capture: true },
  { name: "en-desktop", path: "/", locale: "en-US", device: "windows", mobile: false, timeZone: "Asia/Shanghai", capture: true },
  { name: "zh-mobile", path: "/zh/", locale: "zh-CN", device: "android", mobile: true, timeZone: "Asia/Shanghai", capture: true },
  { name: "en-mobile", path: "/", locale: "en-US", device: "iphone", mobile: true, timeZone: "America/Phoenix", capture: true },
  { name: "zh-bankruptcy", path: "/zh/bankruptcy/", locale: "zh-CN", device: "linux", mobile: false, timeZone: "America/Phoenix", capture: false },
] as const;

for (const entry of cases) {
  test(`download release: ${entry.name} device matching and release-ready metadata`, async ({ browser }, testInfo) => {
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
      const notes = section.locator("[data-release-notes]");
      await expect(section).toBeVisible();
      await expect(section.locator(".current-release")).toContainText("v0.1.5");
      const releaseTime = section.locator("[data-current-time]");
      await expect(releaseTime).toBeHidden();
      await expect(releaseTime).not.toHaveAttribute("datetime", /.+/);
      // 发布尚未公开，真实时间未知；不要把打包时间或旧版发布时间写入网页。
      const pendingTime = zh ? "发布时间待确认" : "Release time pending confirmation";
      await expect(section.locator("[data-current-time-fallback]")).toContainText(pendingTime);
      await expect(notes.locator("[data-release-time]")).toContainText(pendingTime);
      await expect(notes.locator("[data-release-version]")).toHaveText("v0.1.5");
      if (device.asset) {
        await expect(download).toBeVisible();
        await expect(download).toHaveAttribute("href", release + device.asset);
        await expect(download).toContainText(device.label!);
        await expect(download).not.toHaveAttribute("data-login-trigger");
        await expect(notes.locator("[data-release-size]")).toHaveText(`${device.asset} · ${device.sizeLabel}`);
        await expect(notes.locator("[data-release-checksum]")).toHaveText(device.sha256!);
        await expect(section.locator("[data-platform].recommended")).toHaveCount(1);
        await expect(section.locator("[data-match-badge]:visible")).toHaveCount(1);
        await expect(section.locator("[data-current-release-link]:visible")).toHaveCount(1);
        await expect(section.locator("[data-current-release-link]")).toHaveAttribute("href", "https://github.com/MainListActivity/surreal_ck/releases/tag/v0.1.5");
      } else {
        await expect(download).toBeHidden();
        await expect(download).not.toHaveAttribute("href", /.+/);
        await expect(web).toHaveAttribute("data-web-only", "");
        await expect(web).toHaveClass(/button-primary/);
        await expect(section.locator("[data-current-release-link]:visible")).toHaveCount(0);
        await expect(section.locator("#download-title")).toHaveText("Use Jiji in your browser");
        await expect(notes.locator("[data-release-size]")).toHaveText("No matching installer for this device");
        await expect(notes.locator("[data-release-checksum]")).toHaveText("No matching installer for this device");
      }
      await expect(web).toBeVisible();
      await expect(section.locator("[data-platform] a, select")).toHaveCount(0);
      await expect(notes.getByRole("heading", { name: zh ? "0.1.5 版本说明" : "0.1.5 release notes" })).toBeVisible();
      await expect(notes).toContainText(zh ? "0.1.4 及更早的正式发布版本从未保存聊天记录" : "Version 0.1.4 and earlier public releases never saved chat history");
      await expect(notes).toContainText(zh ? "每组 3–8 人（含自己）" : "Each group has 3–8 people including you");
      await expect(notes).toContainText(zh ? "在线文字群聊（实验功能）" : "Online text groups (experimental)");
      await expect(notes).toContainText(zh ? "不会离线补发" : "there is no later delivery");
      await expect(notes).toContainText(zh ? "其他系统打开网页会议" : "Other systems open meetings on the web");
      await expect(notes).toContainText(zh ? "读取前清除" : "cleared before reading");
      await expect(notes).toContainText(zh ? "保留原钥匙串" : "Keep the existing Keychain");
      await expect(notes).toContainText(zh ? "Mac 首次打开" : "Mac, first launch");
      await expect(notes).toContainText(zh ? "Windows 首次打开" : "Windows, first launch");
      await expect(section.locator('a[href*="/releases/download/v0.1.4/"]')).toHaveCount(0);
      // 只核本地实际按钮属性；发布资产公开后再做免登录下载、大小/SHA-256、真实发布时间核对。
      await expect(section.locator('a[href*="/releases/download/v0.1.5/"]')).toHaveCount(device.asset ? 1 : 0);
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
          matchedDownload: await download.getAttribute("href"),
          matchedAsset: device.asset, matchedAssetSizeBytes: device.sizeBytes, matchedAssetSha256: device.sha256,
          sizeText: await notes.locator("[data-release-size]").textContent(),
          checksumText: await notes.locator("[data-release-checksum]").textContent(),
          releaseVersion: await notes.locator("[data-release-version]").textContent(),
          releaseTimeText: await notes.locator("[data-release-time]").textContent(), publishedAt: null,
          timezone: entry.timeZone, downloadAvailability: "pending-publication-check",
        }, null, 2) + "\n");
      }
    } finally {
      await context.close();
    }
  });
}
